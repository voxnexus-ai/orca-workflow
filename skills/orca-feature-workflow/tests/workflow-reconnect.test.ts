import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { acknowledgeNotification, listNotifications } from "../scripts/workflow-notification";
import { listInbox, persistMessage } from "../scripts/workflow-inbox";
import { listSupplements, registerSupplement } from "../scripts/workflow-supplement";

const scripts = resolve(import.meta.dir, "../scripts");
const evidenceRoot = resolve(import.meta.dir, "../../../.orca-tmp/workflow-reconnect/sandbox");
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));

function call(script: string, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, join(scripts, script), ...args]);
  if (result.exitCode !== 0) throw new Error(`${script} failed (${result.exitCode}): ${result.stderr.toString()}\n${result.stdout.toString()}`);
  return result.stdout.toString();
}
function stateVersion(dir: string) { return digest(readFileSync(join(dir, "workflow-state.json"))); }
function submit(dir: string, id: string, action: string, extra: string[] = []) {
  return call("workflow-coordinator.ts", "decide", "--run-dir", dir, "--decision-id", id,
    "--expected-version", stateVersion(dir), "--action", action, "--observation", "isolated sandbox fact",
    "--reason", "reconnect integration walkthrough", "--verify", "Run state and native task identity", ...extra);
}
function waitFor(predicate: () => boolean, timeout = 10_000) {
  const until = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > until) throw new Error("timed out waiting for isolated workflow event");
    Bun.sleepSync(25);
  }
}
function taskRecord(dir: string, decision: string) {
  const path = join(dir, "coordinator-decisions", `${digest(decision)}.json`);
  return json(path);
}
function checkpoint(dir: string, step: string, tasks: string, workerCalls: string) {
  const folder = join(evidenceRoot, basename(resolve(dir, "..")), step); mkdirSync(folder, { recursive: true });
  const snapshot = { step, state: json(join(dir, "workflow-state.json")), native_tasks: JSON.parse(tasks),
    decisions: files(join(dir, "coordinator-decisions")), supplements: files(join(dir, "coordinator-investigations")),
    inbox: files(join(dir, "inbox")), notifications: files(join(dir, "notifications")), worker_calls: workerCalls };
  writeFileSync(join(folder, "snapshot.json"), JSON.stringify(snapshot, null, 2) + "\n");
  writeFileSync(join(folder, "worker-start.log"), workerCalls);
  return snapshot;
}
function files(dir: string) {
  return existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith(".json")).map(name => ({ name, value: json(join(dir, name)) })) : [];
}
function stop(child: ReturnType<typeof Bun.spawn>) {
  if (child.exitCode === null) child.kill("SIGTERM");
  return child.exited;
}
function rmPending(dir: string) { rmSync(join(dir, "runner-pending.json"), { force: true }); }

test("controlled reconnect integration keeps supplemental receipt and external merge behind the original gate", async () => {
  mkdirSync(evidenceRoot, { recursive: true });
  const root = join(evidenceRoot, `run-${Date.now()}`); mkdirSync(root);
  const dir = join(root, "run"), worktree = join(root, "project"), fakeBin = join(root, "bin");
  mkdirSync(dir); mkdirSync(worktree); mkdirSync(fakeBin);
  // Keep every Git operation inside this isolated repository, never the enclosing worktree.
  const origin = join(root, "origin.git");
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", cwd, ...args], { timeout: 5000 });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  git(worktree, "init", "-q", "-b", "main");
  git(worktree, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "sandbox base");
  git(root, "init", "--bare", "-q", "-b", "main", origin);
  git(worktree, "remote", "add", "origin", origin);
  git(worktree, "push", "-q", "origin", "HEAD:main");
  git(worktree, "fetch", "-q", "origin");
  const nativeTasks = join(root, "tasks.json"), workerCalls = join(root, "worker-start.log"), workerCount = join(root, "worker-count");
  const fakeOrca = join(fakeBin, "orca"), fakeGh = join(fakeBin, "gh");
  writeFileSync(nativeTasks, "[]"); writeFileSync(workerCalls, ""); writeFileSync(workerCount, "0");
  const init = Bun.spawnSync([process.execPath, join(scripts, "workflowctl.ts"), "init", "--run-dir", dir,
    "--repo", worktree, "--request", "reconnect regression sandbox"]);
  expect(init.exitCode).toBe(0);
  const approval = join(dir, "approval.json"); writeFileSync(approval, JSON.stringify({ approved: true }));
  const statePath = join(dir, "workflow-state.json"), state = json(statePath);
  const acceptedSpec = join(dir, "accepted-spec.md"), acceptedPlan = join(dir, "accepted-plan.md");
  const draftSpec = join(dir, "draft-spec.md"), draftPlan = join(dir, "draft-plan.md"), proposal = join(dir, "change-proposal.md");
  writeFileSync(acceptedSpec, "approved requirements\n"); writeFileSync(acceptedPlan, "approved plan\n");
  writeFileSync(draftSpec, "malformed draft\n"); writeFileSync(draftPlan, "malformed plan\n"); writeFileSync(proposal, "malformed proposal\n");
  state.stage = "change_approval";
  state.artifacts.spec = { path: acceptedSpec, sha256: digest(readFileSync(acceptedSpec, "utf8")) };
  state.artifacts.plan = { path: acceptedPlan, sha256: digest(readFileSync(acceptedPlan, "utf8")) };
  state.artifacts.approval = { path: approval, sha256: digest(readFileSync(approval, "utf8")), binds: {
    spec: digest(readFileSync(acceptedSpec, "utf8")), plan: digest(readFileSync(acceptedPlan, "utf8")) } };
  state.artifacts.change_proposal = { path: proposal, sha256: digest(readFileSync(proposal, "utf8")) };
  state.change_request = { round: 1, revision: 1, dir: join(dir, "change", "1"), spec: draftSpec, plan: draftPlan,
    spec_sha256: digest(readFileSync(draftSpec, "utf8")), plan_sha256: digest(readFileSync(draftPlan, "utf8")), from: "implement" };
  writeFileSync(statePath, JSON.stringify(state, null, 2));
  const revised = Bun.spawnSync([process.execPath, join(scripts, "workflowctl.ts"), "revise-change", "--run-dir", dir,
    "--reason", "correct the proposal against the approved request", "--actor", "coordinator"]);
  expect(revised.exitCode).toBe(0);
  const revisionState = json(statePath), archive = join(dir, "change", "1", "revisions", "1");
  expect(revisionState.stage).toBe("change_proposal");
  expect(revisionState.history.at(-1)).toMatchObject({ outcome: "change_proposal_revised", details: { actor: "coordinator", revision: "2" } });
  expect(existsSync(join(archive, "change_proposal.md"))).toBe(true);
  expect(existsSync(join(archive, "spec.md"))).toBe(true);
  expect(existsSync(join(archive, "plan.md"))).toBe(true);
  const stats = statSync(worktree);
  const runnerConfig = join(dir, "runner.json");
  writeFileSync(runnerConfig, JSON.stringify({ run_dir: dir, orca_run: "run_reconnect", coordinator: "term_coordinator",
    worktree, worktree_identity: { dev: stats.dev, ino: stats.ino }, poll_seconds: 1, question_router_enabled: false,
    resident: false, worker_agent: "codex" }));
  Bun.spawnSync([process.execPath, join(scripts, "workflow-runner.ts"), "resume", "--run-dir", dir],
    { env: { ...process.env, ORCA_ADE_BIN: "/bin/false" }, stdout: "ignore", stderr: "ignore", timeout: 5000 });
  const proposalTask = readdirSync(join(dir, "tasks")).map(name => readFileSync(join(dir, "tasks", name), "utf8"))
    .find(text => text.includes("Stage: change_proposal")) ?? "";
  expect(proposalTask).toContain("correct the proposal against the approved request");
  expect(proposalTask).toContain(archive);
  expect(proposalTask).toContain("not rejected by the user");
  checkpoint(dir, "01-proposal-revision-and-writer-brief", "[]", proposalTask);
  rmPending(dir);
  const newProposal = join(dir, "change-proposal-revision-2.md");
  writeFileSync(draftSpec, "revised requirements\n"); writeFileSync(draftPlan, "revised plan\n"); writeFileSync(newProposal, "corrected proposal\n");
  call("workflowctl.ts", "record", "--run-dir", dir, "--artifact", "change_proposal", "--file", newProposal);
  call("workflowctl.ts", "transition", "--run-dir", dir, "--outcome", "done");
  expect(json(statePath).stage).toBe("change_approval");
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ decision_id: "hold-test", reason: "keep the original gate paused" }));
  writeFileSync(runnerConfig, JSON.stringify({ run_dir: dir, orca_run: "run_reconnect", coordinator: "term_coordinator",
    worktree, worktree_identity: { dev: stats.dev, ino: stats.ino }, poll_seconds: 1, question_router_enabled: true,
    resident: true, worker_agent: "codex" }));
  writeFileSync(fakeOrca, `#!/bin/sh
case "$1 $2" in
  'orchestration task-list') bun -e 'const fs=require("fs"), tasks=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); for(let i=1;i<=Number(fs.readFileSync(process.argv[2],"utf8"));i++) if(!tasks.some(t=>t.id==="supp_task_"+i)) tasks.push({id:"supp_task_"+i,run_id:"run_reconnect",dispatch_id:"supp_dispatch_"+i,created_by_terminal_handle:"term_coordinator",status:"dispatched"}); console.log(JSON.stringify({ok:true,result:{tasks}}))' ${quote(nativeTasks)} ${quote(workerCount)} ;;
  'orchestration check') echo '{"ok":true,"result":{"messages":[]}}' ;;
  'orchestration worker-start')
    count=$(cat ${quote(workerCount)}); count=$((count + 1)); echo "$count" > ${quote(workerCount)}
    printf '%s\\n' "$*" >> ${quote(workerCalls)}
    echo "{\\"ok\\":true,\\"result\\":{\\"taskId\\":\\"supp_task_$count\\",\\"dispatchId\\":\\"supp_dispatch_$count\\",\\"terminalHandle\\":\\"supp_terminal_$count\\"}}" ;;
  'orchestration dispatch-show')
    wanted=1; previous=''; for arg in "$@"; do if [ "$previous" = --task ]; then wanted="\${arg#supp_task_}"; fi; previous="$arg"; done
    echo "{\\"ok\\":true,\\"result\\":{\\"dispatch\\":{\\"id\\":\\"supp_dispatch_$wanted\\",\\"task_id\\":\\"supp_task_$wanted\\",\\"run_id\\":\\"run_reconnect\\",\\"creator_handle\\":\\"term_coordinator\\",\\"assignee_handle\\":\\"supp_terminal_$wanted\\",\\"status\\":\\"completed\\",\\"completed_at\\":\\"2026-11-06T00:00:00Z\\"}}}" ;;
  'terminal show') echo '{"ok":true,"result":{"terminal":{"connected":true}}}' ;;
  'terminal send') echo '{"ok":true,"result":{"send":{"prompt":{"requestId":"notice","stages":["input_accepted"]}}}}' ;;
  *) echo "unexpected fake Orca command: $*" >&2; exit 99 ;;
esac
`);
  chmodSync(fakeOrca, 0o755);
  writeFileSync(fakeGh, `#!/bin/sh
echo '{"url":"https://github.test/org/repo/pull/19","number":19,"state":"MERGED","mergeCommit":{"oid":"feedbeef"}}'
`);
  chmodSync(fakeGh, 0o755);

  const env = { ...process.env, ORCA_ADE_BIN: fakeOrca, PATH: `${fakeBin}:${process.env.PATH}`,
    ORCA_WORKFLOW_WAIT_REST_SECONDS: "0.05", ORCA_WORKFLOW_ORCA_WAIT: "0", ORCA_WORKFLOW_NOTIFICATION_RETRY_MS: "20" };
  const start = () => Bun.spawn([process.execPath, join(scripts, "workflow-runner.ts"), "resume", "--run-dir", dir],
    { env, stdout: "ignore", stderr: "pipe" });
  const snapshots: any[] = [];
  let child = start();
  try {
    // Real coordinator CLI -> resident runner -> fake Orca native worker-start.
    submit(dir, "supplement-investigate", "dispatch", ["--instruction", "Inspect whether the sandbox can reproduce the old proposal.",
      "--purpose", "investigate", "--scope", "change proposal reproduction", "--return-stage", "implement"]);
    waitFor(() => taskRecord(dir, "supplement-investigate").status === "applied");
    const first = listSupplements(dir)[0];
    expect(first).toMatchObject({ schema: 2, source_stage: "change_approval", task: "supp_task_1", dispatch: "supp_dispatch_1",
      terminal: "supp_terminal_1", purpose: "investigate", return_stage: "implement", status: "running" });
    snapshots.push(checkpoint(dir, "02-supplement-dispatched", readFileSync(nativeTasks, "utf8"), readFileSync(workerCalls, "utf8")));
    await stop(child);

    // Exercise the two additional declared purposes through the actual coordinator/runner entry.
    submit(dir, "supplement-prepare", "dispatch", ["--instruction", "Prepare the isolated environment.", "--purpose", "prepare"]);
    submit(dir, "supplement-default", "dispatch", ["--instruction", "直接实现", "--scope", "default investigation remains read-only"]);
    child = start();
    waitFor(() => taskRecord(dir, "supplement-prepare").status === "applied" && taskRecord(dir, "supplement-default").status === "applied");
    const registered = listSupplements(dir);
    expect(registered.find(item => item.decision_id === "supplement-prepare")).toMatchObject({ purpose: "prepare", source_stage: "change_approval", return_stage: "change_approval", change_round: 1, change_revision: 2 });
    expect(registered.find(item => item.decision_id === "supplement-default")).toMatchObject({ purpose: "investigate", return_stage: "change_approval" });
    expect(readFileSync(workerCalls, "utf8")).toContain("Environment preparation only");
    expect(readFileSync(workerCalls, "utf8")).toContain("Read-only investigation");
    await stop(child);

    // Revise while supplementary work is still running; its eventual receipt must expose the old revision.
    call("workflowctl.ts", "revise-change", "--run-dir", dir, "--reason", "supersede the proposal while investigations run", "--actor", "coordinator");
    call("workflowctl.ts", "record", "--run-dir", dir, "--artifact", "change_proposal", "--file", newProposal);
    call("workflowctl.ts", "transition", "--run-dir", dir, "--outcome", "done");
    expect(json(statePath).change_request.revision).toBe(3);

    // Native completion and matching worker_done are independent facts. Filing the message is still not receipt.
    const taskReport = { reportedBy: "supp_terminal_1", outcome: "succeeded", dispatchId: "supp_dispatch_1" };
    writeFileSync(nativeTasks, JSON.stringify([{ id: "supp_task_1", run_id: "run_reconnect", dispatch_id: "supp_dispatch_1",
      status: "completed", result: JSON.stringify(taskReport) }]));
    persistMessage(dir, "run_reconnect", { id: "supplement-done", type: "worker_done", run_id: "run_reconnect",
      task_id: "supp_task_1", dispatch_id: "supp_dispatch_1", from: "supp_terminal_1", from_handle: "supp_terminal_1",
      payload: { outcome: "succeeded", reportPath: "/sandbox/report.md", taskId: "supp_task_1", dispatchId: "supp_dispatch_1" } } as any);
    call("workflow-coordinator.ts", "claim", "--run-dir", dir, "--id", "supplement-done");
    submit(dir, "archive-done", "archive", ["--source-id", "supplement-done"]);
    child = start();
    waitFor(() => taskRecord(dir, "archive-done").status === "applied");
    expect(listSupplements(dir).find(item => item.decision_id === "supplement-investigate")!.status).toBe("completed_pending_receipt");
    expect(listNotifications(dir).some(item => item.source?.event === "supplement_old_revision")).toBe(true);
    expect(listInbox(dir).find(item => item.id === "supplement-done")?.resolved_at).toBeTruthy();
    await stop(child);

    const stateBeforeReceipt = readFileSync(statePath, "utf8");
    submit(dir, "receive-done", "receive_supplement", ["--source-id", "supplement-done", "--supplement", "supplement-investigate", "--verdict", "accept"]);
    child = start();
    waitFor(() => taskRecord(dir, "receive-done").status === "applied");
    expect(listSupplements(dir).find(item => item.decision_id === "supplement-investigate")).toMatchObject({ status: "accepted", receipt: { source_id: "supplement-done", verdict: "accept", obsolete_version: true } });
    expect(readFileSync(statePath, "utf8")).toBe(stateBeforeReceipt);
    snapshots.push(checkpoint(dir, "03-supplement-received", readFileSync(nativeTasks, "utf8"), readFileSync(workerCalls, "utf8")));
    await stop(child);

    // The actual change approval adopts the revised drafts; the original stage's next implementation brief contains the accepted result.
    const changeApproval = Bun.spawnSync([process.execPath, join(scripts, "workflowctl.ts"), "approve", "--run-dir", dir,
      "--channel", "conversation", "--decision", "change_develop", "--actor", "user", "--source-text", "approve revised change",
      "--source-time", new Date().toISOString()]);
    expect(changeApproval.exitCode).toBe(0);
    expect(json(statePath).stage).toBe("implement");
    const preauth = Bun.spawnSync([process.execPath, join(scripts, "workflowctl.ts"), "preauthorize-merge", "--run-dir", dir,
      "--channel", "conversation", "--actor", "user", "--source-text", "merge when checks pass", "--source-time", new Date().toISOString()]);
    expect(preauth.exitCode).toBe(0);
    expect(JSON.parse(preauth.stdout.toString()).remaining_merge_gates).toBeTruthy();
    await stop(child);
    rmSync(join(dir, "coordinator-hold.json"), { force: true });
    const configBeforeBrief = json(runnerConfig);
    writeFileSync(runnerConfig, JSON.stringify({ ...configBeforeBrief, resident: false, question_router_enabled: false }));
    const briefProcess = Bun.spawnSync([process.execPath, join(scripts, "workflow-runner.ts"), "resume", "--run-dir", dir],
      { env: { ...env, ORCA_ADE_BIN: "/bin/false", ORCA_WORKFLOW_JUDGE_ANSWER: JSON.stringify({ all: true, reason: "sandbox scope routing" }) }, timeout: 5000 });
    writeFileSync(join(root, "implementation-brief-command.log"), briefProcess.stdout.toString() + briefProcess.stderr.toString());
    writeFileSync(join(root, "implementation-brief-process.json"), JSON.stringify({ exit_code: briefProcess.exitCode, error: briefProcess.error?.message ?? null }));
    expect(briefProcess.error?.message).toBeUndefined();
    writeFileSync(runnerConfig, JSON.stringify(configBeforeBrief));
    const implementationTask = readdirSync(join(dir, "tasks")).map(name => readFileSync(join(dir, "tasks", name), "utf8"))
      .find(text => text.includes("Stage: implement")) ?? "";
    expect(implementationTask).toContain("/sandbox/report.md");
    expect(implementationTask).toContain('"obsolete_version":true');
    snapshots.push(checkpoint(dir, "04-original-implementation-brief", readFileSync(nativeTasks, "utf8"), implementationTask));
    writeFileSync(statePath, JSON.stringify({ ...json(statePath), stage: "implement" }, null, 2));
    rmPending(dir);
    writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ decision_id: "hold-test", reason: "hold after main-stage brief" }));
    expect(json(statePath).stage).toBe("implement");
    // Once a successful task snapshot established the gate baseline, an unregistered native Task is only reported as unknown.
    child = start();
    waitFor(() => {
      const baselineFile = join(dir, "runner-state-conflict-baselines.json");
      return existsSync(baselineFile) && Object.values(json(baselineFile)).some((item: any) => item.gate_instance?.includes('"implement"'));
    });
    await stop(child);
    writeFileSync(nativeTasks, JSON.stringify([
      { id: "supp_task_1", run_id: "run_reconnect", dispatch_id: "supp_dispatch_1", status: "completed", result: JSON.stringify(taskReport) },
      { id: "unregistered_task", run_id: "run_reconnect", status: "dispatched" },
    ]));
    child = start();
    waitFor(() => listNotifications(dir).some(item => item.kind === "state_conflict" && item.source?.event === "unregistered_task"));
    const unknown = listNotifications(dir).find(item => item.kind === "state_conflict" && item.source?.event === "unregistered_task")!;
    expect(unknown.body).toContain("unknown destination");
    expect(unknown.body.toLowerCase()).not.toContain("violation");
    expect(json(statePath).stage).toBe("implement");
    snapshots.push(checkpoint(dir, "05-unregistered-task-unknown-only", readFileSync(nativeTasks, "utf8"), readFileSync(workerCalls, "utf8")));
    await stop(child);

    // A registered PR observed as externally merged creates a durable reminder but no workflow merge record or transition.
    const pr = join(dir, "pr.json"), prUrl = "https://github.test/org/repo/pull/19";
    writeFileSync(pr, JSON.stringify({ url: prUrl, number: 19, head_commit: "head1234" }));
    const withPr = json(statePath); withPr.artifacts.pr = { path: pr, sha256: digest(readFileSync(pr, "utf8")) };
    writeFileSync(statePath, JSON.stringify(withPr, null, 2));
    child = start();
    waitFor(() => listNotifications(dir).some(item => item.kind === "state_conflict" && item.source?.event === "external_merge"));
    const merged = listNotifications(dir).find(item => item.kind === "state_conflict" && item.source?.event === "external_merge")!;
    expect(merged.body).toContain("MERGED");
    expect(json(statePath).stage).toBe("implement");
    expect(json(statePath).artifacts.merge).toBeUndefined();
    expect(readFileSync(workerCalls, "utf8").split("worker-start").length - 1).toBe(3);
    snapshots.push(checkpoint(dir, "06-external-merge-reminder-only", readFileSync(nativeTasks, "utf8"), readFileSync(workerCalls, "utf8")));
  } finally {
    await stop(child);
    const pending = listNotifications(dir).filter(item => item.kind === "state_conflict");
    writeFileSync(join(root, "final-summary.json"), JSON.stringify({ run_dir: dir, run: "run_reconnect", snapshots,
      final_stage: json(statePath).stage, conflicts: pending.map(item => ({ event: item.source?.event, key: item.key, status: item.status, body: item.body })) }, null, 2) + "\n");
  }
});

for (const stage of ["change_approval", "merge_approval"]) test(`registered external merge at ${stage} stays advisory through hold and restart`, () => {
  mkdirSync(evidenceRoot, { recursive: true });
  const root = join(evidenceRoot, `${stage}-${Date.now()}`); mkdirSync(root);
  const dir = join(root, "run"), bin = join(root, "bin"); mkdirSync(dir); mkdirSync(bin);
  const url = "https://github.test/org/repo/pull/20", calls = join(root, "gh-calls.log"), sends = join(root, "sends.log");
  writeFileSync(calls, ""); writeFileSync(sends, "");
  const fake = join(bin, "orca");
  writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[]}}' ;;
  'orchestration check') echo '{"ok":true,"result":{"messages":[]}}' ;;
  'terminal send') printf '%s\n' "$*" >> ${quote(sends)}; echo '{"ok":true,"result":{"send":{"prompt":{"requestId":"notice","stages":["turn_started"]}}}}' ;;
  *) exit 99 ;;
esac
`);
  chmodSync(fake, 0o755);
  const gh = join(bin, "gh");
  writeFileSync(gh, `#!/bin/sh
printf '%s\n' "$*" >> ${quote(calls)}
echo '{"url":"${url}","state":"MERGED","mergeCommit":{"oid":"deadbeef"}}'
`);
  chmodSync(gh, 0o755);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_bound", coordinator: "coordinator", worktree: root,
    question_router_enabled: true, resident: false, poll_seconds: 1 }));
  const statePath = join(dir, "workflow-state.json"), original: any = { run_id: "controller", request: "external merge observation", stage,
    artifacts: {}, history: [], ...(stage === "change_approval" ? { change_request: { round: 1, revision: 1 } } : {}) };
  writeFileSync(statePath, JSON.stringify(original));
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ decision_id: "hold", reason: "preserve approval" }));
  const execute = () => {
    const result = Bun.spawnSync([process.execPath, join(scripts, "workflow-runner.ts"), "resume", "--run-dir", dir],
      { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ORCA_ADE_BIN: fake }, timeout: 10_000 });
    writeFileSync(join(root, `runner-${readFileSync(calls, "utf8").split("\n").length}.log`), result.stdout.toString() + result.stderr.toString());
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  execute();
  expect(readFileSync(calls, "utf8")).toBe(""); // No registered PR means no GitHub read.
  const pr = join(dir, "pr.json"); writeFileSync(pr, JSON.stringify({ url, head_commit: "abcdef1" }));
  original.artifacts.pr = { path: pr, sha256: digest(readFileSync(pr, "utf8")) };
  writeFileSync(statePath, JSON.stringify(original));
  execute();
  const first = listNotifications(dir).find(item => item.source?.event === "external_merge")!;
  expect(first).toBeTruthy();
  expect(readFileSync(sends, "utf8")).toContain(join(dir, "notifications"));
  expect(first.attempts.some(attempt => attempt.state === "turn_started")).toBe(true);
  execute();
  const incidents = listNotifications(dir).filter(item => item.source?.event === "external_merge");
  expect(incidents).toHaveLength(1);
  expect(incidents[0].instance_id).toBe(first.instance_id);
  expect(json(statePath)).toEqual(original);
  expect(existsSync(join(dir, "delivery", "merge.json"))).toBe(false);
  expect(listNotifications(dir).some(item => item.kind === "merge_completed_notice")).toBe(false);
});


test("preauthorization and both public status entries expose the same remaining gates at all requested stages", () => {
  mkdirSync(evidenceRoot, { recursive: true });
  const root = join(evidenceRoot, `status-${Date.now()}`); mkdirSync(root);
  const fake = join(root, "fake-orca");
  writeFileSync(fake, "#!/bin/sh\necho '{\"ok\":true,\"result\":{\"tasks\":[]}}'\n"); chmodSync(fake, 0o755);
  for (const stage of ["change_approval", "create_pr", "merge_approval"]) {
    const dir = join(root, stage); mkdirSync(dir);
    call("workflowctl.ts", "init", "--run-dir", dir, "--request", "preauthorization status view");
    const statePath = join(dir, "workflow-state.json"), state = json(statePath);
    const approval = join(dir, "approval.json"); writeFileSync(approval, "{}\n");
    state.stage = stage; state.artifacts.approval = { path: approval, sha256: digest(readFileSync(approval, "utf8")) };
    state.development_profile = { omit_stages: ["docs_review"] };
    if (stage === "change_approval") state.change_request = { round: 1, revision: 2, from: "implement" };
    writeFileSync(statePath, JSON.stringify(state));
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_status", coordinator: "coordinator", worktree: root, run_dir: dir }));
    const pre = JSON.parse(call("workflowctl.ts", "preauthorize-merge", "--run-dir", dir, "--actor", "user", "--channel", "conversation", "--source-text", "merge after checks", "--source-time", new Date().toISOString()));
    const before = readFileSync(statePath, "utf8");
    const coordinator = JSON.parse(call("workflow-coordinator.ts", "status", "--run-dir", dir));
    const runner = Bun.spawnSync([process.execPath, join(scripts, "workflow-runner.ts"), "status", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake, PATH: `${root}:${process.env.PATH}` }, timeout: 5000 });
    expect(runner.exitCode, runner.stderr.toString()).toBe(0);
    const status = JSON.parse(runner.stdout.toString());
    expect(coordinator.remaining_merge_gates).toEqual(pre.remaining_merge_gates);
    expect(status.merge_gates).toEqual(pre.remaining_merge_gates);
    expect(pre.remaining_merge_gates.preauthorization.source_text).toBe("merge after checks");
    expect(pre.remaining_merge_gates.preauthorization.recorded_at).toBeTruthy();
    expect(JSON.stringify(pre.remaining_merge_gates)).not.toContain("docs_review");
    if (stage === "change_approval") expect(pre.remaining_merge_gates.branches).toHaveLength(2);
    if (stage === "merge_approval") expect(pre.remaining_merge_gates.gates).toEqual(["CI", "merge"]);
    expect(readFileSync(statePath, "utf8")).toBe(before);
    writeFileSync(join(dir, "observed-status.json"), JSON.stringify({ preauthorization: pre, coordinator, runner: status }, null, 2));
  }
});


function crObserverFixture(stage = "change_approval", native = false) {
  mkdirSync(evidenceRoot, { recursive: true });
  const root = mkdtempSync(join(evidenceRoot, "cr-observer-")), dir = join(root, "run"); mkdirSync(dir);
  call("workflowctl.ts", "init", "--run-dir", dir, "--request", "CR observation boundary");
  const statePath = join(dir, "workflow-state.json"), state = json(statePath), tasksPath = join(root, "tasks.json"), fake = join(root, "orca");
  const spec = join(dir, "spec.md"), plan = join(dir, "plan.md"), proposal = join(dir, "proposal.md");
  writeFileSync(spec, "requirements"); writeFileSync(plan, "plan"); writeFileSync(proposal, "proposal");
  state.stage = stage; state.change_request = { round: 1, revision: 1, from: "implement", dir, spec, plan, spec_sha256: digest("requirements"), plan_sha256: digest("plan") };
  state.artifacts.change_proposal = { path: proposal, sha256: digest("proposal") };
  writeFileSync(statePath, JSON.stringify(state));
  const hold = join(dir, "coordinator-hold.json"); writeFileSync(hold, JSON.stringify({ decision_id: "hold-a", reason: "bounded test hold" }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_cr", coordinator: "coordinator", worktree: root, question_router_enabled: true, resident: false, poll_seconds: 1 }));
  const nativeTask = { id: "native", run_id: "run_cr", status: "completed", dispatch_id: "native-ctx", result: JSON.stringify({ reportedBy: "native-worker", outcome: "succeeded", dispatchId: "native-ctx" }) };
  writeFileSync(tasksPath, JSON.stringify(native ? [nativeTask] : []));
  if (native) registerSupplement(dir, "run_cr", state, { decision_id: "native", expected_state_version: "version", verification_scope: ["inspect"] },
    { taskId: "native", dispatchId: "native-ctx", terminalHandle: "native-worker" });
  writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
 'orchestration check') echo '{"ok":true,"result":{"messages":[]}}' ;;
 'orchestration task-list') printf '{"ok":true,"result":{"tasks":%s}}\n' "$(cat ${quote(tasksPath)})" ;;
 'orchestration dispatch-show') echo 'native Dispatch read unavailable' >&2; exit 1 ;;
 'terminal send') echo '{"ok":true,"result":{"send":{"prompt":{"requestId":"notice","stages":["turn_started"]}}}}' ;;
 *) exit 99 ;;
esac
`); chmodSync(fake, 0o755);
  let calls = 0;
  const run = () => {
    const result = Bun.spawnSync([process.execPath, join(scripts, "workflow-runner.ts"), "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake, PATH: `${root}:${process.env.PATH}` }, timeout: 5000 });
    writeFileSync(join(root, `observation-${++calls}.log`), result.stdout.toString() + result.stderr.toString());
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  const unknown = { id: "unregistered", run_id: "run_cr", status: "dispatched", dispatch_id: "unknown-ctx", assignee_handle: "unknown-worker" };
  return { root, dir, statePath, hold, tasksPath, run, unknown, nativeTask };
}

test("CR: hold and release preserve an approval incident and its first successful Task baseline", () => {
  const f = crObserverFixture(); f.run();
  writeFileSync(f.tasksPath, JSON.stringify([f.unknown])); f.run();
  const original = listNotifications(f.dir).find(item => item.source?.event === "unregistered_task")!;
  acknowledgeNotification(f.dir, { run: "run_cr", id: original.id, instance_id: original.instance_id, coordinator: "coordinator" });
  writeFileSync(f.hold, JSON.stringify({ decision_id: "hold-b", reason: "same approval gate" })); f.run();
  rmSync(f.hold); f.run();
  const records = listNotifications(f.dir).filter(item => item.source?.event === "unregistered_task");
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ id: original.id, instance_id: original.instance_id, status: "received" });
  expect(Object.keys(json(join(f.dir, "runner-state-conflict-baselines.json")))).toHaveLength(1);
});

test("CR: unavailable supplement Dispatch does not discard a successful Task snapshot", () => {
  const f = crObserverFixture("change_approval", true); f.run();
  expect(existsSync(join(f.dir, "runner-state-conflict-baselines.json"))).toBe(true);
  writeFileSync(f.tasksPath, JSON.stringify([f.nativeTask, f.unknown])); f.run();
  expect(listNotifications(f.dir).filter(item => item.source?.event === "unregistered_task")).toHaveLength(1);
  expect(listInbox(f.dir).some(item => item.type === "supplement_native_completion")).toBe(false);
});

test("CR: returned proposal workers retain their known Task destination", () => {
  const f = crObserverFixture("change_proposal"); f.run();
  writeFileSync(join(f.dir, "send-backs.json"), JSON.stringify([{ stage: "change_proposal", task: "old-proposal", by: "runner", entered: 0, reason: "missing output" }]));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ accepted: true, sent_back: "old-proposal", reason: "missing output" }));
  writeFileSync(f.tasksPath, JSON.stringify([{ id: "old-proposal", run_id: "run_cr", status: "completed" }])); f.run();
  expect(listNotifications(f.dir).filter(item => item.source?.event === "unregistered_task")).toHaveLength(0);
});


for (const mode of ["active", "expired", "other-stage", "other-pending", "one-shot", "failed-read"]) test(`PR observer respects GitHub wait identity and unknown evidence: ${mode}`, async () => {
  const f = crObserverFixture(), configPath = join(f.dir, "runner.json"), calls = join(f.root, "gh-calls.log");
  const url = "https://github.test/org/repo/pull/21", gh = join(f.root, "gh"), failure = join(f.root, "gh-failure");
  writeFileSync(calls, "");
  writeFileSync(gh, `#!/bin/sh
printf '%s\n' "$*" >> ${quote(calls)}
if test -f ${quote(failure)}; then echo unavailable >&2; exit 1; fi
echo '{"url":"${url}","state":"MERGED","mergeCommit":{"oid":"deadbeef"}}'
`); chmodSync(gh, 0o755);
  const pr = join(f.dir, "pr.json"); writeFileSync(pr, JSON.stringify({ url }));
  const state = json(f.statePath); state.artifacts.pr = { path: pr, sha256: digest(readFileSync(pr, "utf8")) };
  writeFileSync(f.statePath, JSON.stringify(state)); f.run();
  const incident = listNotifications(f.dir).find(item => item.source?.event === "external_merge")!;
  expect(incident).toBeTruthy();
  acknowledgeNotification(f.dir, { run: "run_cr", id: incident.id, instance_id: incident.instance_id, coordinator: "coordinator" });
  writeFileSync(calls, ""); writeFileSync(f.tasksPath, JSON.stringify([f.unknown]));
  const pending = { task: "current-task", dispatch_receipt: "current-receipt", handoff: "current-handoff", accepted: true };
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify(pending));
  const identity = JSON.stringify([mode === "other-stage" ? "implement" : state.stage,
    mode === "other-pending" ? "old-task" : pending.task, pending.dispatch_receipt, pending.handoff]);
  if (mode !== "failed-read") writeFileSync(join(f.dir, "runner-github-read-wait.json"), JSON.stringify({ identity,
    next_attempt_at_ms: mode === "expired" ? 0 : Date.now() + 60_000 }));
  else writeFileSync(failure, "1");
  if (["one-shot", "failed-read"].includes(mode)) f.run();
  else {
    writeFileSync(configPath, JSON.stringify({ ...json(configPath), resident: true }));
    rmSync(join(f.dir, "runner-mode.json"), { force: true });
    const child = Bun.spawn([process.execPath, join(scripts, "workflow-runner.ts"), "resume", "--run-dir", f.dir], {
      env: { ...process.env, ORCA_ADE_BIN: join(f.root, "orca"), PATH: `${f.root}:${process.env.PATH}`, ORCA_WORKFLOW_ORCA_WAIT: "0", ORCA_WORKFLOW_POLL_MS: "100" },
      stdout: "pipe", stderr: "pipe" });
    const output = new Response(child.stdout).text(), errors = new Response(child.stderr).text();
    try {
      // This durable wait is reached only after the observation round, rather than sleeping to prove absence.
      waitFor(() => existsSync(join(f.dir, "runner-mode.json")) && json(join(f.dir, "runner-mode.json")).reason === "coordinator_hold");
    } finally {
      await stop(child);
      writeFileSync(join(f.root, "resident-observer.log"), await output + await errors);
    }
  }
  expect(readFileSync(calls, "utf8").includes("pr view")).toBe(mode !== "active");
  const incidents = listNotifications(f.dir).filter(item => item.source?.event === "external_merge");
  expect(incidents).toHaveLength(1);
  expect(incidents[0]).toMatchObject({ id: incident.id, instance_id: incident.instance_id, status: "received" });
  expect(listNotifications(f.dir).filter(item => item.source?.event === "unregistered_task")).toHaveLength(1);
  expect(json(f.statePath)).toEqual(state);
});
