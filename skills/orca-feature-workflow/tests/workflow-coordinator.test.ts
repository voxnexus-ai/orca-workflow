import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { acquireDirLock } from "../scripts/workflow-run-lock";
import { claimCoordinatorMessage, submitCoordinatorDecision, pendingCoordinatorDecisions,
  settleCoordinatorDecision, workflowStateVersion } from "../scripts/workflow-coordinator";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "workflow-coordinator-"));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run-1", stage: "implement" }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "orca-run-1", coordinator: "term-1" }));
  mkdirSync(join(dir, "inbox"));
  const message = { id: "mail-1", run_id: "orca-run-1", type: "progress", raw: "补充报告", received_at: "2026-10-07T00:00:00.000Z" };
  writeFileSync(join(dir, "inbox", `${createHash("sha256").update(message.id).digest("hex")}.json`), JSON.stringify(message));
  return dir;
}

function cli(dir: string, ...args: string[]) {
  const call = Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/workflow-coordinator.ts"), ...args, "--run-dir", dir]);
  return { code: call.exitCode, out: call.stdout.toString(), err: call.stderr.toString() };
}

function decision(dir: string, action: "archive" | "continue_original" | "dispatch" = "archive") {
  return { decision_id: "decision-1", source_ids: ["mail-1"], expected_state_version: workflowStateVersion(dir),
    action, reason: "核对了原任务与补充报告", affected_tasks: ["task-1"], verification_scope: ["unit_verify"],
    ...(action === "dispatch" ? { instruction: "核对补充报告" } : {}) };
}

test("supplemental report is claimed and classified by a coordinator decision, not by message type", () => {
  const dir = fixture();
  expect(claimCoordinatorMessage(dir, "mail-1").claimed_at).toBeTruthy();
  const recorded = submitCoordinatorDecision(dir, decision(dir, "continue_original"));
  expect(recorded.action).toBe("continue_original");
  expect(pendingCoordinatorDecisions(dir).map(item => item.decision_id)).toEqual(["decision-1"]);
  const inbox = JSON.parse(readFileSync(join(dir, "inbox", `${createHash("sha256").update("mail-1").digest("hex")}.json`), "utf8"));
  expect(inbox.resolved_at).toBeUndefined();
  settleCoordinatorDecision(dir, "decision-1", "applied");
  const resolved = JSON.parse(readFileSync(join(dir, "inbox", `${createHash("sha256").update("mail-1").digest("hex")}.json`), "utf8"));
  expect(resolved.resolution_id).toBe("decision-1");
  expect(resolved.resolved_at).toBeTruthy();
});

test("stale Run version rejects a decision without consuming its message", () => {
  const dir = fixture();
  claimCoordinatorMessage(dir, "mail-1");
  const input = decision(dir);
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run-1", stage: "unit_verify" }));
  expect(() => submitCoordinatorDecision(dir, input)).toThrow(/version/i);
  expect(pendingCoordinatorDecisions(dir)).toEqual([]);
});

test("same decision ID is idempotent and conflicting payload is rejected", () => {
  const dir = fixture();
  claimCoordinatorMessage(dir, "mail-1");
  const input = decision(dir, "dispatch");
  expect(submitCoordinatorDecision(dir, input).decision_id).toBe("decision-1");
  expect(submitCoordinatorDecision(dir, input).decision_id).toBe("decision-1");
  expect(pendingCoordinatorDecisions(dir)).toHaveLength(1);
  expect(() => submitCoordinatorDecision(dir, { ...input, instruction: "不同指令" })).toThrow(/conflict/i);
});

test("runner marks a decision applied once and later replays cannot dispatch it again", () => {
  const dir = fixture();
  claimCoordinatorMessage(dir, "mail-1");
  submitCoordinatorDecision(dir, decision(dir, "dispatch"));
  expect(settleCoordinatorDecision(dir, "decision-1", "applied").status).toBe("applied");
  expect(settleCoordinatorDecision(dir, "decision-1", "applied").status).toBe("applied");
  expect(pendingCoordinatorDecisions(dir)).toEqual([]);
  expect(() => settleCoordinatorDecision(dir, "decision-1", "rejected", "late rejection")).toThrow(/already/i);
});

test("status remains read-only when a resolved message is locked by another process", () => {
  const dir = fixture();
  claimCoordinatorMessage(dir, "mail-1");
  submitCoordinatorDecision(dir, decision(dir));
  settleCoordinatorDecision(dir, "decision-1", "applied");
  const path = join(dir, "inbox", `${createHash("sha256").update("mail-1").digest("hex")}.json`);
  const before = readFileSync(path, "utf8");
  const release = acquireDirLock(`${path}.lock`)!;
  try {
    const status = cli(dir, "status");
    expect(status.code, status.err).toBe(0);
    expect(pendingCoordinatorDecisions(dir)).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(before);
  } finally { release(); }
});

test("applied decision survives a busy inbox and is reconciled after the lock is released", async () => {
  const dir = fixture();
  claimCoordinatorMessage(dir, "mail-1");
  submitCoordinatorDecision(dir, decision(dir));
  const path = join(dir, "inbox", `${createHash("sha256").update("mail-1").digest("hex")}.json`);
  const release = acquireDirLock(`${path}.lock`)!;
  try {
    expect(settleCoordinatorDecision(dir, "decision-1", "applied").status).toBe("applied");
    expect(pendingCoordinatorDecisions(dir)).toEqual([]);
    expect(JSON.parse(readFileSync(path, "utf8")).resolved_at).toBeUndefined();
  } finally { release(); }
  const { reconcileAppliedCoordinatorDecisions } = await import("../scripts/workflow-coordinator");
  reconcileAppliedCoordinatorDecisions(dir);
  const resolved = JSON.parse(readFileSync(path, "utf8"));
  expect(resolved.resolution_id).toBe("decision-1");
  expect(resolved.resolved_at).toBeTruthy();
  reconcileAppliedCoordinatorDecisions(dir);
  expect(JSON.parse(readFileSync(path, "utf8")).resolved_at).toBe(resolved.resolved_at);
});

test("an applied decision owns its source while inbox bookkeeping is deferred", () => {
  const dir = fixture();
  claimCoordinatorMessage(dir, "mail-1");
  const input = decision(dir);
  submitCoordinatorDecision(dir, input);
  const path = join(dir, "inbox", `${createHash("sha256").update("mail-1").digest("hex")}.json`);
  const release = acquireDirLock(`${path}.lock`)!;
  try {
    settleCoordinatorDecision(dir, "decision-1", "applied");
    expect(JSON.parse(readFileSync(path, "utf8")).resolution_id).toBeUndefined();
    expect(() => submitCoordinatorDecision(dir, { ...input, decision_id: "decision-2" })).toThrow(/already.*decision/);
    expect(submitCoordinatorDecision(dir, input).status).toBe("applied");
  } finally { release(); }
});

test("a concurrent decision writer cannot pass the source ownership check", () => {
  const dir = fixture();
  claimCoordinatorMessage(dir, "mail-1");
  const input = decision(dir);
  const release = acquireDirLock(join(dir, "coordinator-decisions.lock"))!;
  try {
    expect(() => submitCoordinatorDecision(dir, input)).toThrow(/busy/);
    expect(pendingCoordinatorDecisions(dir)).toEqual([]);
  } finally { release(); }
  expect(submitCoordinatorDecision(dir, input).status).toBe("pending");
  expect(() => submitCoordinatorDecision(dir, { ...input, decision_id: "other-writer" })).toThrow(/already.*decision/);
});

test("rejected decision keeps its source claimed so the coordinator can revise the route", () => {
  const dir = fixture();
  claimCoordinatorMessage(dir, "mail-1");
  submitCoordinatorDecision(dir, decision(dir));
  expect(settleCoordinatorDecision(dir, "decision-1", "rejected", "Task is still running").status).toBe("rejected");
  const inbox = JSON.parse(readFileSync(join(dir, "inbox", `${createHash("sha256").update("mail-1").digest("hex")}.json`), "utf8"));
  expect(inbox.claimed_at).toBeTruthy();
  expect(inbox.resolved_at).toBeUndefined();
  expect(submitCoordinatorDecision(dir, { ...decision(dir), decision_id: "decision-2", action: "archive" }).decision_id).toBe("decision-2");
});

test("decisions require an explicit reason, source and verification scope", () => {
  const dir = fixture();
  claimCoordinatorMessage(dir, "mail-1");
  const input = decision(dir);
  expect(() => submitCoordinatorDecision(dir, { ...input, reason: "" })).toThrow(/reason/i);
  expect(() => submitCoordinatorDecision(dir, { ...input, source_ids: [] })).toThrow(/source/i);
  expect(() => submitCoordinatorDecision(dir, { ...input, verification_scope: [] })).toThrow(/verification/i);
});

test("coordinator CLI shows state and inbox, then claims and records an explicit decision", () => {
  const dir = fixture();
  const status = cli(dir, "status", "--json");
  expect(status.code, status.err).toBe(0);
  expect(JSON.parse(status.out)).toMatchObject({ run_id: "run-1", stage: "implement", inbox: { received: 1, claimed: 0 } });
  const inbox = cli(dir, "inbox", "--json");
  expect(inbox.code, inbox.err).toBe(0);
  expect(JSON.parse(inbox.out).map((item: any) => item.id)).toEqual(["mail-1"]);
  expect(cli(dir, "claim", "--id", "mail-1").code).toBe(0);
  const version = workflowStateVersion(dir);
  const decided = cli(dir, "decide", "--decision-id", "decision-1", "--source-id", "mail-1",
    "--expected-version", version, "--action", "continue_original", "--reason", "沿原任务处理",
    "--affected-task", "task-1", "--verify", "unit_verify");
  expect(decided.code, decided.err).toBe(0);
  expect(JSON.parse(decided.out).action).toBe("continue_original");
});

test("hold and dispatch aliases still require a claimed source, version, reason and verification scope", () => {
  const dir = fixture();
  const version = workflowStateVersion(dir);
  const base = ["--decision-id", "decision-1", "--source-id", "mail-1", "--expected-version", version,
    "--reason", "等待 QA 补证据", "--affected-task", "task-1", "--verify", "unit_verify"];
  expect(cli(dir, "hold", ...base).code).toBe(1);
  expect(cli(dir, "claim", "--id", "mail-1").code).toBe(0);
  expect(JSON.parse(cli(dir, "hold", ...base).out).action).toBe("hold");
  const another = fixture();
  expect(cli(another, "claim", "--id", "mail-1").code).toBe(0);
  const dispatchArgs = [...base];
  dispatchArgs[dispatchArgs.indexOf("--expected-version") + 1] = workflowStateVersion(another);
  expect(cli(another, "dispatch", ...dispatchArgs).err).toContain("instruction");
  expect(JSON.parse(cli(another, "dispatch", ...dispatchArgs, "--instruction", "查验补充结果").out).action).toBe("dispatch");
});

test("a direct user instruction can hold the Run without an inbox message", () => {
  const dir = fixture();
  const held = cli(dir, "hold", "--decision-id", "user-hold-1", "--expected-version", workflowStateVersion(dir),
    "--reason", "用户要求暂停核对", "--verify", "unit_verify", "--user-text", "先停下，等我看报告",
    "--user-channel", "conversation", "--user-source-id", "turn-42", "--user-time", "2026-10-07T00:10:00.000Z");
  expect(held.code, held.err).toBe(0);
  expect(JSON.parse(held.out)).toMatchObject({ action: "hold", source_ids: [], user_source: { text: "先停下，等我看报告", source_id: "turn-42" } });
});

function skipFixture() {
  const dir = fixture();
  const repo = join(dir, "repo");
  const init = spawnSync("git", ["init", "-q", repo]);
  expect(init.status).toBe(0);
  spawnSync("git", ["-C", repo, "config", "user.name", "Workflow Test"]);
  spawnSync("git", ["-C", repo, "config", "user.email", "test@example.test"]);
  writeFileSync(join(repo, "app.txt"), "first\n");
  expect(spawnSync("git", ["-C", repo, "add", "app.txt"]).status).toBe(0);
  expect(spawnSync("git", ["-C", repo, "commit", "-qm", "initial"]).status).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  writeFileSync(statePath, JSON.stringify({ run_id: "run-1", stage: "code_review", request: "需求 A", repo_path: repo,
    artifacts: { spec: { sha256: "approved-spec-a" }, plan: { sha256: "approved-plan-a" } } }));
  return { dir, repo };
}

test("skip CLI derives proposal scope from current Run and Git tree", () => {
  const { dir } = skipFixture();
  const proposal = cli(dir, "skip-propose", "--stage", "code_review", "--consequence", "本轮没有独立代码审查");
  expect(proposal.code, proposal.err).toBe(0);
  const value = JSON.parse(proposal.out);
  expect(value.stage).toBe("code_review");
  expect(value.scope.code_sha256).toBeTruthy();
  expect(value.scope.requirements_sha256).toBeTruthy();
  const authorized = cli(dir, "skip-authorize", "--proposal-id", value.id, "--actor", "SIMULATED owner",
    "--user-channel", "conversation", "--user-text", "这次跳过 code_review", "--user-source-id", "turn-44",
    "--user-time", "2026-10-07T00:15:00.000Z", "--decision", "approve_skip", "--authorized-stage", "code_review");
  expect(authorized.code, authorized.err).toBe(0);
  expect(JSON.parse(authorized.out).proposal_id).toBe(value.id);
});

test("coordinator records one user reading for an exact group of skipped stages", () => {
  const { dir } = skipFixture();
  const stages = ["e2e_verify", "test_acceptance"];
  const proposed = cli(dir, "skip-propose", "--stage", stages[0], "--stage", stages[1],
    "--consequence", "用户已自行验收，缺少 QA 和 TR 报告");
  expect(proposed.code, proposed.err).toBe(0);
  const proposal = JSON.parse(proposed.out);
  expect(proposal.stages).toEqual(stages);
  const bad = cli(dir, "skip-authorize", "--proposal-id", proposal.id, "--actor", "SIMULATED owner",
    "--user-channel", "conversation", "--user-text", "跳过 QA 和 TR", "--user-source-id", "turn-group",
    "--user-time", "2026-10-07T00:15:00.000Z", "--decision", "approve_skip", "--authorized-stage", stages[0]);
  expect(bad.code).toBe(1);
  const good = cli(dir, "skip-authorize", "--proposal-id", proposal.id, "--actor", "SIMULATED owner",
    "--user-channel", "conversation", "--user-text", "跳过 QA 和 TR", "--user-source-id", "turn-group",
    "--user-time", "2026-10-07T00:15:00.000Z", "--decision", "approve_skip",
    "--authorized-stage", stages[0], "--authorized-stage", stages[1]);
  expect(good.code, good.err).toBe(0);
  expect(JSON.parse(good.out).stages).toEqual(stages);
});

test("skip CLI refuses to authorize a proposal after code changes", () => {
  const { dir, repo } = skipFixture();
  const proposal = JSON.parse(cli(dir, "skip-propose", "--stage", "code_review", "--consequence", "无本轮审查").out);
  writeFileSync(join(repo, "app.txt"), "second\n");
  const result = cli(dir, "skip-authorize", "--proposal-id", proposal.id, "--actor", "SIMULATED owner",
    "--user-channel", "conversation", "--user-text", "这次跳过 code_review", "--user-source-id", "turn-45",
    "--user-time", "2026-10-07T00:20:00.000Z", "--decision", "approve_skip", "--authorized-stage", "code_review");
  expect(result.code).toBe(1);
  expect(result.err).toMatch(/scope|version|版本/i);
});

test("blocked e2e rejects forward test_fix at submission and explains legal recovery", () => {
  const dir = fixture();
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ stage: "blocked", artifacts: { approval: {} },
    history: [{ from: "e2e_verify", to: "blocked" }] }));
  claimCoordinatorMessage(dir, "mail-1");
  const input = { ...decision(dir), action: "back" as const, target_stage: "test_fix" };
  expect(() => submitCoordinatorDecision(dir, input)).toThrow(/valid back targets: implement, e2e_verify.*--target-stage e2e_verify/s);
  expect(pendingCoordinatorDecisions(dir)).toEqual([]);
  expect(() => submitCoordinatorDecision(dir, input)).toThrow(/repair instructions in --reason.*scope in --verify/);
  expect(submitCoordinatorDecision(dir, { ...input, target_stage: "e2e_verify" }).status).toBe("pending");
});

test("async rejection creates a durable unclaimed message once and restart repairs missing delivery", async () => {
  const { listInbox, inboxToTell } = await import("../scripts/workflow-inbox");
  const { reconcileAppliedCoordinatorDecisions } = await import("../scripts/workflow-coordinator");
  const dir = fixture(); claimCoordinatorMessage(dir, "mail-1");
  submitCoordinatorDecision(dir, decision(dir));
  settleCoordinatorDecision(dir, "decision-1", "rejected", "state changed while queued");
  const rejected = listInbox(dir).filter(x => x.type === "coordinator_decision_rejected");
  expect(rejected).toHaveLength(1);
  expect(rejected[0].raw.body).toContain("state changed while queued");
  expect(rejected[0].raw.body).toContain("not executed");
  expect(inboxToTell(dir).map(x => x.id)).toContain(rejected[0].id);
  const path = join(dir, "inbox", `${createHash("sha256").update(rejected[0].id).digest("hex")}.json`);
  const { unlinkSync } = await import("node:fs"); unlinkSync(path);
  reconcileAppliedCoordinatorDecisions(dir);
  expect(listInbox(dir).filter(x => x.type === "coordinator_decision_rejected")).toHaveLength(1);
  claimCoordinatorMessage(dir, rejected[0].id);
  settleCoordinatorDecision(dir, "decision-1", "rejected", "state changed while queued");
  reconcileAppliedCoordinatorDecisions(dir);
  expect(listInbox(dir).filter(x => x.type === "coordinator_decision_rejected")).toHaveLength(1);
  expect(inboxToTell(dir).map(x => x.id)).not.toContain(rejected[0].id);
});

test.each([
  ["blocked", "e2e_verify", "test_fix", true, [], false],
  ["blocked", "e2e_verify", "e2e_verify", true, [], true],
  ["blocked", "e2e_verify", "implement", true, [], true],
  ["blocked", "e2e_verify", "spec", true, [], false],
  ["blocked", "e2e_verify", "plan", true, [], false],
  ["blocked", "e2e_verify", "e2e_verify", true, ["e2e_verify"], false],
  ["code_review", "", "test_fix", true, [], true],
  ["plan_review", "", "spec", false, [], true],
  ["complete", "", "implement", true, [], false],
])("back preflight preserves gates from %s/%s to %s", (stage, origin, target, approved, omissions, allowed) => {
  const dir = fixture();
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ stage, artifacts: approved ? { approval: {} } : {},
    history: origin ? [{ from: origin, to: "blocked" }] : [], development_profile: { omit_stages: omissions } }));
  claimCoordinatorMessage(dir, "mail-1");
  const submit = () => submitCoordinatorDecision(dir, { ...decision(dir), action: "back", target_stage: target });
  if (allowed) expect(submit().status).toBe("pending");
  else { expect(submit).toThrow(); expect(pendingCoordinatorDecisions(dir)).toHaveLength(0); }
});

test("back preflight lists and explains retrying an original blocked review stage", () => {
  const dir = fixture();
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ stage: "blocked", artifacts: { approval: {} },
    history: [{ from: "code_review", to: "blocked" }] }));
  claimCoordinatorMessage(dir, "mail-1");
  const input = { ...decision(dir), action: "back" as const, target_stage: "docs_update" };
  expect(() => submitCoordinatorDecision(dir, input)).toThrow(/valid back targets: .*code_review.*--target-stage code_review/s);
  expect(submitCoordinatorDecision(dir, { ...input, target_stage: "code_review" }).status).toBe("pending");
});

test("a failed rejection inbox write leaves durable rejection for runner recovery", async () => {
  const { listInbox } = await import("../scripts/workflow-inbox");
  const { reconcileAppliedCoordinatorDecisions, allCoordinatorDecisions } = await import("../scripts/workflow-coordinator");
  const { rmdirSync } = await import("node:fs");
  const dir = fixture(); claimCoordinatorMessage(dir, "mail-1");
  submitCoordinatorDecision(dir, decision(dir));
  const path = join(dir, "inbox", `${createHash("sha256").update("coordinator-decision-rejected:decision-1").digest("hex")}.json`);
  mkdirSync(path); // Fail after the rejection record is durable, before its inbox entry exists.
  expect(() => settleCoordinatorDecision(dir, "decision-1", "rejected", "state changed")).toThrow();
  expect(allCoordinatorDecisions(dir)[0].status).toBe("rejected");
  rmdirSync(path); reconcileAppliedCoordinatorDecisions(dir);
  expect(listInbox(dir).filter(x => x.type === "coordinator_decision_rejected")).toHaveLength(1);
});

test("claim immediately records notification receipt without a running runner", () => {
  const dir = fixture();
  const { ensureNotification, listNotifications } = require("../scripts/workflow-notification");
  ensureNotification(dir, { run: "orca-run-1", key: "inbox:mail-1", kind: "inbox", body: "report", coordinator: "term-1", source: { message_id: "mail-1" } });
  claimCoordinatorMessage(dir, "mail-1");
  expect(listNotifications(dir)[0].status).toBe("received");
  expect(listNotifications(dir)[0].attempts).toHaveLength(0);
});

test("supplement dispatch purpose is structural and status exposes merge gates without writing state", () => {
  const dir = fixture();
  claimCoordinatorMessage(dir, "mail-1");
  const input = decision(dir, "dispatch");
  expect(() => submitCoordinatorDecision(dir, { ...input, purpose: "implement" } as any)).toThrow("main workflow");
  expect(() => submitCoordinatorDecision(dir, { ...input, purpose: "unknown" } as any)).toThrow("main workflow");
  const accepted = submitCoordinatorDecision(dir, { ...input, instruction: "直接实现" });
  expect(accepted.purpose).toBeUndefined(); // absence means investigation, not a keyword-derived permission
  const statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "merge_approval";
  state.merge_preauthorization = { actor: "owner", source_text: "CI通过就合", recorded_at: "2026-11-06T00:00:00Z" };
  writeFileSync(statePath, JSON.stringify(state));
  const before = readFileSync(statePath, "utf8"), result = cli(dir, "status");
  expect(result.code, result.err).toBe(0);
  expect(JSON.parse(result.out).remaining_merge_gates).toMatchObject({ message: "已保存授权、尚未满足合入条件", gates: ["CI", "merge"],
    preauthorization: { source_text: "CI通过就合", recorded_at: "2026-11-06T00:00:00Z" } });
  expect(readFileSync(statePath, "utf8")).toBe(before);
});
