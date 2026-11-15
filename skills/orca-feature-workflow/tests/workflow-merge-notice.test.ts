import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { listNotifications } from "../scripts/workflow-notification";

function fixture(stage = "complete") {
  const dir = mkdtempSync(join(tmpdir(), "workflow-merge-notice-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "fixture request"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  const pr = { url: "https://github.com/example/repo/pull/50", head_commit: "a".repeat(40) };
  const merge = { ...pr, merged_head: pr.head_commit, merge_commit: "b".repeat(40), verified_at: new Date().toISOString() };
  const prPath = join(dir, "pr.json"); writeFileSync(prPath, JSON.stringify(pr));
  state.stage = stage;
  state.artifacts.pr = { path: prPath, sha256: createHash("sha256").update(readFileSync(prPath)).digest("hex") };
  writeFileSync(statePath, JSON.stringify(state));
  mkdirSync(join(dir, "delivery")); writeFileSync(join(dir, "delivery", "merge.json"), JSON.stringify(merge));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_test", worktree: dir, poll_seconds: 1 }));
  const fake = join(dir, "orca"), calls = join(dir, "sends.jsonl"), response = join(dir, "response.json");
  writeFileSync(response, JSON.stringify({ requestId: "completion-request", stages: ["input_accepted", "turn_started"] }));
  writeFileSync(fake, `#!${process.execPath}\nimport {appendFileSync,readFileSync} from 'node:fs';
const args=process.argv.slice(2);
if(args[0]==='terminal' && args[1]==='send') {
 appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');
 console.log(JSON.stringify({ok:true,result:{send:{prompt:JSON.parse(readFileSync(${JSON.stringify(response)},'utf8'))}}}));
} else console.log(JSON.stringify({ok:true,result:{tasks:[],messages:[]}}));\n`);
  chmodSync(fake, 0o755);
  const env = { ...process.env, ORCA_ADE_BIN: fake, HOME: dir, PATH: `${dir}:${process.env.PATH}` };
  const argv = [process.execPath, runner, "resume", "--run-dir", dir];
  const run = () => Bun.spawnSync(argv, { env });
  const sent = (): string[][] => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  return { dir, state, statePath, pr, merge, run, sent, response, env, argv, notice: join(dir, "merge-completed-notice.json") };
}

const put = (path: string, text: string) => { writeFileSync(`${path}.tmp`, text); renameSync(`${path}.tmp`, path); };
const completion = (f: ReturnType<typeof fixture>) => listNotifications(f.dir).find(x => x.kind === "merge_completed")!;
function due(f: ReturnType<typeof fixture>) {
  const item = completion(f), folder = join(f.dir, "notifications");
  put(join(folder, `${item.id}.json`), JSON.stringify({ ...item, next_attempt_ms: 0 }));
  const wake = join(folder, "wake-state.json");
  put(wake, JSON.stringify({ ...JSON.parse(readFileSync(wake, "utf8")), next_at_ms: 0 }));
  const summary = JSON.parse(readFileSync(f.notice, "utf8"));
  put(f.notice, JSON.stringify({ ...summary, at: new Date(Date.now() - 31_000).toISOString() }));
}
function receive(f: ReturnType<typeof fixture>) {
  const item = completion(f);
  const reply = Bun.spawnSync([process.execPath, f.argv[1], "notification-ack", "--run-dir", f.dir,
    "--id", item.id, "--instance", item.instance_id, "--coordinator", "term_test"], { env: f.env });
  expect(reply.exitCode, reply.stderr.toString()).toBe(0);
}

test("verified completion stores the actual merge separately from CI and stops only after receipt", () => {
  const f = fixture();
  const ci = { key: `merged-${f.pr.head_commit}`, delivered: true, text: "approved and going ahead, not merged yet" };
  writeFileSync(join(f.dir, "ci-passed-notice.json"), JSON.stringify(ci));
  const first = f.run(); expect(first.exitCode, first.stderr.toString()).toBe(0);
  expect(f.sent()).toHaveLength(1);
  expect(f.sent()[0].join(" ")).toContain("[workflow notification]");
  expect(completion(f).body).toContain(f.merge.merge_commit);
  expect(completion(f).body).toContain(f.pr.url);
  expect(completion(f).body).toContain("Tell the user now");
  expect(completion(f).status).toBe("pending");
  expect(JSON.parse(readFileSync(f.notice, "utf8"))).toMatchObject({ status: "pending", transport_started: true });
  expect(JSON.parse(readFileSync(join(f.dir, "ci-passed-notice.json"), "utf8"))).toEqual(ci);
  expect(f.run().exitCode).toBe(0); expect(f.sent()).toHaveLength(1);
  receive(f); due(f); expect(f.run().exitCode).toBe(0); expect(f.sent()).toHaveLength(1);
  expect(completion(f).status).toBe("received");
});

test("completion retries the same queued input after resume, without calling an accepted input delivered", () => {
  const f = fixture();
  writeFileSync(f.response, JSON.stringify({ requestId: "queued-completion", stages: ["input_accepted"] }));
  expect(f.run().exitCode).toBe(0);
  expect(JSON.parse(readFileSync(f.notice, "utf8"))).toMatchObject({ status: "pending", request_id: "queued-completion" });
  due(f);
  writeFileSync(f.response, JSON.stringify({ requestId: "queued-completion", stages: ["turn_started"] }));
  expect(f.run().exitCode).toBe(0);
  expect(f.sent()).toHaveLength(2);
  expect(f.sent()[1]).toContain("--retry-request");
  expect(f.sent()[1][f.sent()[1].indexOf("--retry-request") + 1]).toBe("queued-completion");
  expect(f.sent()[1][f.sent()[1].indexOf("--text") + 1]).toBe(f.sent()[0][f.sent()[0].indexOf("--text") + 1]);
  expect(JSON.parse(readFileSync(f.notice, "utf8"))).toMatchObject({ status: "pending", transport_started: true });
});

test("unknown completion keeps its evidence while a later pure wake remains recoverable", () => {
  const f = fixture(); writeFileSync(f.response, "{}");
  const configPath = join(f.dir, "runner.json"), config = JSON.parse(readFileSync(configPath, "utf8"));
  writeFileSync(configPath, JSON.stringify({ ...config, mail_to: "owner@example.test" }));
  f.run(); f.run();
  expect(f.sent()).toHaveLength(1);
  const original = completion(f); expect(original.status).toBe("pending");
  expect(original.attempts[0].state).toBe("unknown");
  due(f); expect(f.run().exitCode).toBe(0); expect(f.sent()).toHaveLength(2);
  expect(f.sent()[1]).not.toContain("--retry-request");
  expect(completion(f).attempts[0]).toEqual(original.attempts[0]);
  expect(completion(f).status).toBe("pending");
});

test("a resident completed runner waits for explicit receipt after transport starts", async () => {
  const f = fixture(), configPath = join(f.dir, "runner.json");
  writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), question_router_enabled: true }));
  writeFileSync(f.response, JSON.stringify({ requestId: "resident-completion", stages: ["input_accepted"] }));
  const child = Bun.spawn(f.argv, { env: { ...f.env, ORCA_WORKFLOW_POLL_MS: "10" }, stdout: "pipe", stderr: "pipe" });
  const output = new Response(child.stdout).text(), errors = new Response(child.stderr).text();
  const until = async (predicate: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!predicate() && Date.now() < deadline) await Bun.sleep(10);
    expect(predicate()).toBe(true);
  };
  try {
    await until(() => existsSync(f.notice) && JSON.parse(readFileSync(f.notice, "utf8")).attempting === false);
    expect(child.exitCode).toBeNull();
    writeFileSync(f.response + ".tmp", JSON.stringify({ requestId: "resident-completion", stages: ["turn_started"] }));
    renameSync(f.response + ".tmp", f.response);
    due(f);
    await until(() => completion(f).attempts.at(-1)?.state === "turn_started");
    expect(child.exitCode).toBeNull(); expect(completion(f).status).toBe("pending");
    expect(f.sent()).toHaveLength(2);
    expect(f.sent()[1][f.sent()[1].indexOf("--retry-request") + 1]).toBe("resident-completion");
    receive(f);
    await until(() => child.exitCode !== null);
    expect(await child.exited, await errors).toBe(0);
    expect(completion(f).status).toBe("received");
    expect(await output).toContain('"stage":"complete"');
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("an expired completion notice ends the resident runner without another send or stale approval wait", async () => {
  const f = fixture(), configPath = join(f.dir, "runner.json");
  writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), question_router_enabled: true }));
  writeFileSync(f.notice, JSON.stringify({ key: `complete-${f.merge.merge_commit}`, text: "original notice",
    request_id: "queued-expired", delivered: false, first_at_ms: Date.now() - 301_000,
    at: new Date(Date.now() - 31_000).toISOString() }));
  writeFileSync(join(f.dir, "runner-mode.json"), JSON.stringify({ mode: "awaiting_decision", stage: "merge_approval" }));
  writeFileSync(join(f.dir, "runner-wait-notice.json"), JSON.stringify({ key: "old-approval" }));
  const child = Bun.spawn(f.argv, { env: { ...f.env, ORCA_WORKFLOW_POLL_MS: "10" }, stdout: "pipe", stderr: "pipe" });
  const output = new Response(child.stdout).text(), errors = new Response(child.stderr).text();
  try {
    const deadline = Date.now() + 2000;
    while (child.exitCode === null && Date.now() < deadline) await Bun.sleep(10);
    expect(child.exitCode).toBe(0);
    expect(await child.exited, await errors).toBe(0);
    expect(f.sent()).toHaveLength(0);
    expect(JSON.parse(readFileSync(f.notice, "utf8"))).toMatchObject({ delivered: false, timed_out: true, request_id: "queued-expired" });
    expect(JSON.parse(readFileSync(join(f.dir, "runner-mode.json"), "utf8"))).toMatchObject({ mode: "finished", stage: "complete" });
    expect(existsSync(join(f.dir, "runner-wait-notice.json"))).toBe(false);
    expect(await output).toContain("merge_completion_notice_timed_out");
    const status = Bun.spawnSync([f.argv[0], f.argv[1], "status", ...f.argv.slice(3)], { env: f.env });
    expect(status.exitCode, status.stderr.toString()).toBe(0);
    expect(JSON.parse(status.stdout.toString()).merge_completion_notice).toMatchObject({ delivered: false, timed_out: true });
    expect(f.run().exitCode).toBe(0);
    expect(f.sent()).toHaveLength(0);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("the last completion retry cannot block beyond its remaining notification budget", async () => {
  const f = fixture(), configPath = join(f.dir, "runner.json");
  writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), question_router_enabled: true }));
  writeFileSync(join(f.dir, "orca"), `#!${process.execPath}\nawait Bun.sleep(10000);\n`);
  writeFileSync(f.notice, JSON.stringify({ key: `complete-${f.merge.merge_commit}`, text: "original notice",
    request_id: "hung-request", delivered: false, first_at_ms: Date.now() - 299_000,
    at: new Date(Date.now() - 31_000).toISOString() }));
  const child = Bun.spawn(f.argv, { env: { ...f.env, ORCA_WORKFLOW_POLL_MS: "10" }, stdout: "pipe", stderr: "pipe" });
  const output = new Response(child.stdout).text(), errors = new Response(child.stderr).text();
  try {
    const deadline = Date.now() + 3000;
    while (child.exitCode === null && Date.now() < deadline) await Bun.sleep(10);
    expect(child.exitCode).toBe(0);
    expect(await child.exited, await errors).toBe(0);
    expect(JSON.parse(readFileSync(f.notice, "utf8"))).toMatchObject({ status: "pending", timed_out: true });
    expect(await output).toContain("merge_completion_notice_timed_out");
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("a long polling interval cannot extend the original completion deadline", async () => {
  const f = fixture(), configPath = join(f.dir, "runner.json");
  writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), question_router_enabled: true, poll_seconds: 600 }));
  writeFileSync(f.notice, JSON.stringify({ key: `complete-${f.merge.merge_commit}`, text: "original notice",
    request_id: "still-queued", delivered: false, first_at_ms: Date.now() - 299_000, at: new Date().toISOString() }));
  const child = Bun.spawn(f.argv, { env: { ...f.env, ORCA_WORKFLOW_POLL_MS: "0" }, stdout: "pipe", stderr: "pipe" });
  const output = new Response(child.stdout).text(), errors = new Response(child.stderr).text();
  try {
    const deadline = Date.now() + 3000;
    while (child.exitCode === null && Date.now() < deadline) await Bun.sleep(10);
    expect(child.exitCode).toBe(0);
    expect(await child.exited, await errors).toBe(0);
    expect(f.sent()).toHaveLength(1);
    expect(f.sent()[0]).not.toContain("--retry-request");
    expect(completion(f).status).toBe("pending");
    expect(JSON.parse(readFileSync(f.notice, "utf8"))).toMatchObject({ status: "pending", timed_out: true });
    expect(await output).toContain("merge_completion_notice_timed_out");
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("cancelled runs and completion without a matching verified merge never claim a merge succeeded", () => {
  const cancelled = fixture("cancelled"); expect(cancelled.run().exitCode).toBe(0); expect(cancelled.sent()).toHaveLength(0);
  const skipped = fixture(); rmSync(join(skipped.dir, "delivery", "merge.json"));
  expect(skipped.run().exitCode).toBe(0); expect(skipped.sent()).toHaveLength(0);
  const mismatched = fixture();
  writeFileSync(join(mismatched.dir, "delivery", "merge.json"), JSON.stringify({ ...mismatched.merge, url: "https://github.com/example/repo/pull/99" }));
  mismatched.run(); expect(mismatched.sent()).toHaveLength(0);
});

test("legacy crashed and corrupt completion summaries cannot replay business text or suppress durable pure wake", () => {
  const crashed = fixture();
  writeFileSync(crashed.notice, JSON.stringify({ key: `complete-${crashed.merge.merge_commit}`, attempting: true,
    text: "original completion notice", delivered: false, at: new Date().toISOString() }));
  crashed.run(); crashed.run();
  expect(crashed.sent()).toHaveLength(1);
  expect(crashed.sent()[0].join(" ")).not.toContain("original completion notice");
  expect(completion(crashed).status).toBe("pending");
  const broken = fixture(); writeFileSync(broken.notice, "{invalid");
  expect(broken.run().exitCode).toBe(0); expect(broken.sent()).toHaveLength(1);
  expect(readFileSync(broken.notice, "utf8")).toBe("{invalid");
  expect(existsSync(`${broken.notice}.fault.json`)).toBe(true);
  expect(completion(broken).status).toBe("pending");
});

test("the approved merge path notifies only after GitHub has confirmed the actual merge", () => {
  const f = fixture("merge"), approval = join(f.dir, "approval.json");
  writeFileSync(approval, JSON.stringify({ run_id: f.state.run_id, decision: "workflow_merge_approved", channel: "conversation",
    source_text: "可以合入", subject: { pr: f.state.artifacts.pr.sha256, pr_url: f.pr.url, head_commit: f.pr.head_commit } }));
  f.state.artifacts.merge_approval = { path: approval, sha256: createHash("sha256").update(readFileSync(approval)).digest("hex") };
  writeFileSync(f.statePath, JSON.stringify(f.state));
  const marker = join(f.dir, "merged"), gh = join(f.dir, "gh");
  writeFileSync(gh, `#!${process.execPath}\nimport {existsSync,writeFileSync} from 'node:fs';
const args=process.argv.slice(2);
if(args[0]==='pr' && args[1]==='view') {
 const merged=existsSync(${JSON.stringify(marker)});
 console.log(JSON.stringify({url:${JSON.stringify(f.pr.url)},headRefOid:${JSON.stringify(f.pr.head_commit)},state:merged?'MERGED':'OPEN',mergeStateStatus:'CLEAN',statusCheckRollup:[],mergeCommit:merged?{oid:${JSON.stringify(f.merge.merge_commit)}}:null}));
} else if(args[0]==='pr' && args[1]==='merge') writeFileSync(${JSON.stringify(marker)},'merged');
else process.exit(1);\n`); chmodSync(gh, 0o755);
  const result = f.run(); expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(existsSync(marker)).toBe(true);
  expect(JSON.parse(readFileSync(f.statePath, "utf8")).stage).toBe("complete");
  expect(f.sent()).toHaveLength(1);
  expect(completion(f).body).toContain("GitHub confirmed");
  expect(f.sent()[0].join(" ")).not.toContain("GitHub confirmed");
  expect(JSON.parse(readFileSync(f.notice, "utf8"))).toMatchObject({ status: "pending", transport_started: true });
});
