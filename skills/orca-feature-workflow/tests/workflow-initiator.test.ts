import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { authorizeSkip, currentSkipScope, proposeSkip } from "../scripts/workflow-skip";

// A Run started by a session the user authorized: that session decides the gates in the user's place,
// only from the session recorded at start, and the user's own words still count.
const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const SESSION = "orca_session_id:seagrass", OTHER = "orca_session_id:someone-else";
const run = (script: string, dir: string, command: string, ...args: string[]) => {
  const p = Bun.spawnSync([process.execPath, script, command, "--run-dir", dir, ...args], { cwd: import.meta.dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};
const cli = (dir: string, command: string, ...args: string[]) => run(ctl, dir, command, ...args);
const state = (dir: string) => JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
const patch = (dir: string, change: (s: any) => void) => { const s = state(dir); change(s); writeFileSync(join(dir, "workflow-state.json"), JSON.stringify(s)); };

function initiated(withAuthorization = true) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-initiator-"));
  const init = cli(dir, "init", "--request", "统筹会话发起的需求", "--initiator-session", SESSION, "--initiator-name", "seagrass-03",
    ...(withAuthorization ? ["--initiator-authorization", "审批都交给 seagrass-03"] : []));
  expect(init.code, init.err).toBe(0);
  return dir;
}
function atMergeApproval(dir: string) {
  const pr = { url: "https://github.com/example/repo/pull/10", head_commit: "ac33fb823ba4becace60e1d96aac0f77ba43f2b9" };
  writeFileSync(join(dir, "pr.json"), JSON.stringify(pr));
  patch(dir, s => { s.stage = "merge_approval"; s.artifacts.pr = { path: join(dir, "pr.json"), sha256: sha(readFileSync(join(dir, "pr.json"))) }; });
  return pr;
}
const approveAs = (dir: string, session: string | undefined, decision: string, text: string) => cli(dir, "approve", "--channel", "initiator",
  ...(session ? ["--initiator-session", session] : []), "--decision", decision, "--source-text", text, "--source-time", "2026-11-15T08:00:00.000Z");

test("init records the initiating session and its authorization; a Run without one is the user's", () => {
  const dir = initiated();
  expect(state(dir).initiator).toMatchObject({ kind: "session", session: SESSION, name: "seagrass-03", authorization_text: "审批都交给 seagrass-03" });
  const mine = mkdtempSync(join(tmpdir(), "workflow-initiator-user-"));
  expect(cli(mine, "init", "--request", "用户自己发起").code).toBe(0);
  expect(state(mine).initiator).toBeUndefined();
  const nameless = mkdtempSync(join(tmpdir(), "workflow-initiator-bad-"));
  expect(cli(nameless, "init", "--request", "x", "--initiator-session", SESSION).err).toContain("--initiator-name");
  expect(cli(nameless, "init", "--request", "x", "--initiator-name", "seagrass-03").err).toContain("describe --initiator-session");
});

test("the initiator approves a merge only from the recorded session, and the record says who decided and who authorized it", () => {
  const dir = initiated(); atMergeApproval(dir);
  expect(approveAs(dir, OTHER, "workflow_merge_approved", "可以合").err).toContain("session recorded at start");
  expect(approveAs(dir, undefined, "workflow_merge_approved", "可以合").err).toContain("does not match");
  expect(state(dir).stage).toBe("merge_approval");
  const ok = approveAs(dir, SESSION, "workflow_merge_approved", "可以合");
  expect(ok.code, ok.err).toBe(0);
  const after = state(dir);
  expect(after.stage).toBe("merge");
  expect(JSON.parse(readFileSync(after.artifacts.merge_approval.path, "utf8"))).toMatchObject({ decision: "workflow_merge_approved", channel: "initiator",
    actor: "seagrass-03", initiator_session: SESSION, source_text: "可以合", user_authorization_text: "审批都交给 seagrass-03" });
});

test("the authorization the initiator relays with a confirmation is recorded; without any the record has none", () => {
  const dir = initiated(false); atMergeApproval(dir);
  expect(cli(dir, "approve", "--channel", "initiator", "--initiator-session", SESSION, "--decision", "workflow_merge_approved",
    "--source-text", "合", "--source-time", "2026-11-15T08:00:00.000Z", "--user-authorization-text", "用户：合入你定").code).toBe(0);
  expect(JSON.parse(readFileSync(state(dir).artifacts.merge_approval.path, "utf8")).user_authorization_text).toBe("用户：合入你定");
  const bare = initiated(false); atMergeApproval(bare);
  expect(approveAs(bare, SESSION, "workflow_merge_approved", "合").code).toBe(0);
  expect(JSON.parse(readFileSync(state(bare).artifacts.merge_approval.path, "utf8"))).not.toHaveProperty("user_authorization_text");
});

test("a Run the user started takes no initiator words, and the user's own words still count on an initiated Run", () => {
  const mine = mkdtempSync(join(tmpdir(), "workflow-initiator-user-"));
  expect(cli(mine, "init", "--request", "用户自己发起").code).toBe(0);
  atMergeApproval(mine);
  expect(approveAs(mine, SESSION, "workflow_merge_approved", "可以合").err).toContain("started by the user");
  const dir = initiated(); atMergeApproval(dir);
  const user = cli(dir, "approve", "--channel", "conversation", "--actor", "owner", "--decision", "manual_merge",
    "--source-text", "我自己合", "--source-time", "2026-11-15T08:00:00.000Z");
  expect(user.code, user.err).toBe(0);
  expect(JSON.parse(readFileSync(state(dir).artifacts.merge_approval.path, "utf8"))).toMatchObject({ channel: "conversation", actor: "owner" });
});

test("the initiator's bug, change to land, requirement change, clarification and merge pre-authorization keep its session", () => {
  const dir = initiated();
  patch(dir, s => { s.stage = "e2e_verify"; s.artifacts.approval = { path: join(dir, "x"), sha256: "0" }; });
  expect(cli(dir, "bug", "--text", "按钮没反应", "--channel", "initiator", "--initiator-session", OTHER).err).toContain("does not match");
  const mine = mkdtempSync(join(tmpdir(), "workflow-initiator-user-"));
  expect(cli(mine, "init", "--request", "用户自己发起").code).toBe(0);
  patch(mine, s => { s.stage = "e2e_verify"; s.artifacts.approval = { path: join(mine, "x"), sha256: "0" }; });
  expect(cli(mine, "bug", "--text", "x", "--channel", "initiator", "--initiator-session", SESSION).err).toContain("started by the user");
  expect(cli(dir, "bug", "--kind", "change", "--text", "加一个导出按钮", "--channel", "initiator", "--initiator-session", SESSION).code).toBe(0);
  expect(state(dir).bugs.at(-1)).toMatchObject({ kind: "change", channel: "initiator", actor: "seagrass-03", initiator_session: SESSION });
  expect(cli(dir, "change", "--text", "导出改成 Excel", "--channel", "initiator", "--initiator-session", SESSION).code).toBe(0);
  expect(state(dir).changes.at(-1)).toMatchObject({ channel: "initiator", initiator_session: SESSION, user_authorization_text: "审批都交给 seagrass-03" });
  const pre = cli(dir, "preauthorize-merge", "--channel", "initiator", "--initiator-session", SESSION, "--source-text", "CI 过了就合", "--source-time", "2026-11-15T08:00:00.000Z");
  expect(pre.code, pre.err).toBe(0);
  expect(state(dir).merge_preauthorization).toMatchObject({ channel: "initiator", actor: "seagrass-03", initiator_session: SESSION });

  const asked = initiated();
  const question = join(asked, "question.json"); writeFileSync(question, JSON.stringify({ question: "要不要分页" }));
  patch(asked, s => { s.stage = "clarify"; s.previous_stage = "spec"; s.pending_question = { path: question, sha256: sha(readFileSync(question)), from: "spec" }; });
  expect(cli(asked, "answer", "--text", "要", "--channel", "initiator", "--initiator-session", OTHER).err).toContain("does not match");
  expect(cli(asked, "answer", "--text", "要", "--channel", "initiator", "--initiator-session", SESSION).code).toBe(0);
  expect(state(asked).clarifications.at(-1)).toMatchObject({ answer: "要", channel: "initiator", actor: "seagrass-03", initiator_session: SESSION });
});

test("a skip the initiator authorized is accepted only from its recorded session", () => {
  const dir = initiated();
  const repo = join(dir, "repo"); mkdirSync(repo);
  expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]).exitCode).toBe(0);
  patch(dir, s => { s.repo_path = repo; s.stage = "merge_approval"; });
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", worktree: repo }));
  const scope = currentSkipScope(dir, repo), proposal = proposeSkip(dir, "merge_approval", "合入批准不再单独确认", scope);
  const source = (session: string) => ({ kind: "user_skip_authorization" as const, actor: "seagrass-03", channel: "initiator" as const,
    initiator_session: session, text: "合入批准跳过", at: "2026-11-15T08:00:00Z", source_id: "initiator-msg-1",
    coordinator_reading: { decision: "approve_skip" as const, stage: "merge_approval" } });
  expect(() => authorizeSkip(dir, proposal.id, source(OTHER), scope)).toThrow("does not match");
  expect(authorizeSkip(dir, proposal.id, source(SESSION), scope).user_source).toMatchObject({ channel: "initiator", initiator_session: SESSION });
});

test("an initiated Run asks its initiator: no approval or question mail goes to the user, the alert still does, and its approval merges", () => {
  const dir = initiated(); const pr = atMergeApproval(dir);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_test", worktree: dir, poll_seconds: 1, mail_to: "owner@example.test", mail_delay_seconds: 0 }));
  const marker = join(dir, "merged"), view = (merged: boolean) => JSON.stringify({ url: pr.url, headRefOid: pr.head_commit, state: merged ? "MERGED" : "OPEN",
    mergeStateStatus: "CLEAN", statusCheckRollup: [], mergeCommit: merged ? { oid: "mergedcommit" } : null });
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nif [ "$1 $2" = "pr view" ]; then if [ -e '${marker}' ]; then echo '${view(true)}'; else echo '${view(false)}'; fi; exit 0; fi\nif [ "$1 $2" = "pr merge" ]; then touch '${marker}'; exit 0; fi\nexit 99\n`);
  chmodSync(join(dir, "gh"), 0o755);
  expect(run(runner, dir, "resume").out).toContain("approval_pending");
  expect(run(runner, dir, "notify").code).toBe(0);
  const asked = run(runner, dir, "ask-user", "--text", "要不要先等 CI？");
  expect(asked.code, asked.err).toBe(0);
  expect(JSON.parse(asked.out.trim().split("\n").at(-1)!)).toMatchObject({ mailed: false, ask_initiator: { session: SESSION } });
  const id = JSON.parse(asked.out.trim().split("\n").at(-1)!).id;
  expect(run(runner, dir, "ask-user", "--answered", id, "--text", "等", "--channel", "initiator", "--initiator-session", OTHER).err).toContain("does not match");
  expect(JSON.parse(readFileSync(join(dir, "coordinator-questions", `${id}.json`), "utf8")).status).toBe("awaiting_user");
  expect(run(runner, dir, "ask-user", "--answered", id, "--channel", "initiator", "--initiator-session", SESSION).err).toContain("exact words");
  expect(run(runner, dir, "ask-user", "--answered", id, "--text", "等", "--channel", "initiator", "--initiator-session", SESSION).code).toBe(0);
  expect(JSON.parse(readFileSync(join(dir, "coordinator-questions", `${id}.json`), "utf8"))).toMatchObject({ status: "answered", answer_channel: "initiator", answer_text: "等",
    initiator_session: SESSION, user_authorization_text: "审批都交给 seagrass-03" });
  const mails = () => existsSync(join(dir, "mail")) ? readdirSync(join(dir, "mail")).filter(name => name.endsWith(".json")) : [];
  expect(mails()).toEqual([]);
  expect(run(runner, dir, "notify", "--reason", "卡住了").code).toBe(0);
  expect(mails().map(name => JSON.parse(readFileSync(join(dir, "mail", name), "utf8")).kind)).toEqual(["alert"]);
  expect(approveAs(dir, SESSION, "workflow_merge_approved", "可以合").code).toBe(0);
  const merged = run(runner, dir, "resume");
  expect(merged.code, merged.err).toBe(0);
  expect(existsSync(marker)).toBe(true);
  expect(state(dir).stage).toBe("complete");
});

test("the initiator approves implementation too, its recorded name stays the actor, and the same words cannot be reused under another name", () => {
  const dir = initiated();
  const spec = join(dir, "spec.md"), plan = join(dir, "plan.md"); writeFileSync(spec, "REQ-1\n"); writeFileSync(plan, "T1\n");
  patch(dir, s => { s.stage = "implementation_approval";
    s.artifacts.spec = { path: spec, sha256: sha(readFileSync(spec)) }; s.artifacts.plan = { path: plan, sha256: sha(readFileSync(plan)) };
    s.development_profile = { omit_stages: ["spec_review", "plan_review", "issue"], workflow_sha256: "x" }; });
  const ok = cli(dir, "approve", "--channel", "initiator", "--initiator-session", SESSION, "--actor", "冒名", "--decision", "approved",
    "--source-text", "开工吧", "--source-time", "2026-11-15T08:00:00.000Z");
  expect(ok.code, ok.err).toBe(0);
  expect(JSON.parse(readFileSync(state(dir).artifacts.approval.path, "utf8"))).toMatchObject({ decision: "approved", channel: "initiator", actor: "seagrass-03" });
  atMergeApproval(dir);
  expect(cli(dir, "approve", "--channel", "initiator", "--initiator-session", SESSION, "--actor", "另一个名字", "--decision", "workflow_merge_approved",
    "--source-text", "开工吧", "--source-time", "2026-11-15T08:00:00.000Z").err).toContain("already used");
});

test("a coordinator decision cannot carry the initiator's words as its user source, and the skip command takes the initiator's session", () => {
  const dir = initiated();
  const repo = join(dir, "repo"); mkdirSync(repo);
  expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]).exitCode).toBe(0);
  patch(dir, s => { s.repo_path = repo; s.stage = "e2e_verify"; s.artifacts.approval = { path: join(dir, "x"), sha256: "0" }; });
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", worktree: repo }));
  const coordinator = resolve(import.meta.dir, "../scripts/workflow-coordinator.ts");
  const decided = run(coordinator, dir, "decide", "--action", "bug", "--decision-id", "d1", "--expected-version", "v", "--reason", "按钮坏了",
    "--user-text", "按钮坏了", "--user-channel", "initiator", "--user-source-id", "m1", "--user-time", "2026-11-15T08:00:00Z");
  expect(decided.err).toContain("--channel initiator");
  const proposal = JSON.parse(run(coordinator, dir, "skip-propose", "--stage", "e2e_verify", "--consequence", "不做真机").out);
  const skip = (session: string) => run(coordinator, dir, "skip-authorize", "--proposal-id", proposal.id, "--decision", "approve_skip", "--authorized-stage", "e2e_verify",
    "--user-channel", "initiator", "--initiator-session", session, "--user-text", "跳过真机", "--user-time", "2026-11-15T08:00:00Z", "--user-source-id", "m2");
  expect(skip(OTHER).err).toContain("does not match");
  const ok = skip(SESSION);
  expect(ok.code, ok.err).toBe(0);
  expect(JSON.parse(ok.out).user_source).toMatchObject({ actor: "seagrass-03", channel: "initiator", initiator_session: SESSION, user_authorization_text: "审批都交给 seagrass-03" });
  // With a worker at work the skip is queued for the runner, carrying the initiator's authorization.
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "e2e_verify", accepted: false }));
  const queued = cli(dir, "skip-stage", "--reason", "发起者同意不做真机");
  expect(queued.code, queued.err).toBe(0);
  expect(JSON.parse(queued.out)).toMatchObject({ outcome: "queued" });
});

test("before merging, an initiator approval is checked against the session the Run recorded", () => {
  const dir = initiated(); const pr = atMergeApproval(dir);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_test", worktree: dir, poll_seconds: 1 }));
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nif [ "$1 $2" = "pr view" ]; then echo '${JSON.stringify({ url: pr.url, headRefOid: pr.head_commit, state: "OPEN", mergeStateStatus: "CLEAN", statusCheckRollup: [], mergeCommit: null })}'; exit 0; fi\nexit 99\n`);
  chmodSync(join(dir, "gh"), 0o755);
  expect(approveAs(dir, SESSION, "workflow_merge_approved", "可以合").code).toBe(0);
  patch(dir, s => { s.initiator.session = OTHER; });
  const refused = run(runner, dir, "resume");
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("merge approval: initiator words must come from the session recorded at start");
});
