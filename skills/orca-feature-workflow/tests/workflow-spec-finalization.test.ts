import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { listNotifications, acknowledgeNotification } from "../scripts/workflow-notification";
import { acceptedSpecCopy } from "../scripts/workflow-spec";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const put = (p: string, value: unknown) => { writeFileSync(`${p}.tmp`, JSON.stringify(value)); renameSync(`${p}.tmp`, p); };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "workflow-spec-final-")), repo = join(dir, "repo"); mkdirSync(repo);
  const git = (...args: string[]) => { const r = Bun.spawnSync(["git", "-C", repo, ...args]); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
  git("init", "-q"); git("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base");
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "fixture"]).exitCode).toBe(0);
  const accepted = "# Spec\nREQ-1 做X\nAC-1 验证X\n", spec = join(repo, "spec.md"); writeFileSync(spec, accepted);
  const entry = { path: spec, sha256: hash(accepted) };
  mkdirSync(join(dir, "accepted")); writeFileSync(acceptedSpecCopy(dir, entry), accepted);
  const issue = join(dir, "issue.json"); put(issue, { url: "https://github.com/example/repo/issues/11", number: 11 });
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  put(statePath, { ...state, stage: "create_pr", history: [{ to: "docs_update", at: "2026-10-01T00:00:00Z" }], artifacts: { spec: entry, issue: { path: issue, sha256: hash(readFileSync(issue, "utf8")) } } });
  const config = { run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 };
  put(join(dir, "runner.json"), config);
  const pr = join(dir, "pr.json"), head = git("rev-parse", "HEAD"); put(pr, { url: "https://github.com/example/repo/pull/10", head_commit: head });
  const handoff = join(dir, "handoff.json"); put(handoff, { stage: "create_pr", outcome: "done", artifacts: { pr } });
  const pending = { stage: "create_pr", handoff, task: "task_pr", terminal: "term_worker", dispatch_receipt: join(dir, "receipt.json"), phase: "dispatched", sent_at: new Date().toISOString() };
  put(join(dir, "runner-pending.json"), pending);
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
 'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_pr","status":"completed","result":"{\\"outcome\\":\\"succeeded\\",\\"reportedBy\\":\\"term_worker\\"}"}]}}' ;;
 'orchestration check') echo check >> '${dir}/checks'; echo '{"ok":true,"result":{"messages":[]}}' ;;
 'terminal send') echo send >> '${dir}/sends'; echo '{"ok":true,"result":{"send":{"prompt":{"requestId":"notice1","stages":["turn_started"]}}}}' ;;
 'terminal close') echo '{"ok":true,"result":{}}' ;;
 *) echo "$*" >> '${dir}/unexpected'; exit 99 ;;
esac
`); chmodSync(fake, 0o755);
  // All GitHub reads/writes go to this temporary fake. No network or business PR.
  writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$1 $2" in
 'pr view') echo '${JSON.stringify({ url: "https://github.com/example/repo/pull/10", headRefOid: head, state: "OPEN", body: "Closes #11" })}' ;;
 'repo view') echo '{"nameWithOwner":"example/repo","hasIssuesEnabled":true}' ;;
 'issue list') echo '[{"url":"https://github.com/example/repo/issues/11","number":11,"body":"<!-- orca-workflow-run:${state.run_id} -->"}]' ;;
 'issue edit') while [ "$1" != '--body-file' ]; do shift; done; cp "$2" '${dir}/issue-body'; echo edit >> '${dir}/writes'; echo '{"reason":"fixture stops before report dispatch"}' > '${dir}/coordinator-hold.json.tmp'; mv '${dir}/coordinator-hold.json.tmp' '${dir}/coordinator-hold.json' ;;
 'issue view') bun -e 'console.log(JSON.stringify({number:11,url:"https://github.com/example/repo/issues/11",body:require("fs").readFileSync("${dir}/issue-body","utf8")}))' ;;
 *) exit 99 ;;
esac
`); chmodSync(join(dir, "gh"), 0o755);
  const env = { ...process.env, ORCA_ADE_BIN: fake, PATH: `${dir}:${process.env.PATH}` };
  return { dir, spec, accepted, pending, statePath, config, env, runner, command: [process.execPath, runner, "resume", "--run-dir", dir] };
}

test("invalid final Spec is a coordinator decision, preserves the completed PR Task and can resume", () => {
  const f = fixture();
  writeFileSync(f.spec, f.accepted + "\n## 最终状态\n- REQ-2 新需求\n");
  const before = readFileSync(f.statePath, "utf8");
  const result = Bun.spawnSync(f.command, { env: f.env });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(readFileSync(join(f.dir, "runner-mode.json"), "utf8"))).toMatchObject({ mode: "awaiting_decision", reason: "final_spec_invalid" });
  expect(readFileSync(f.statePath, "utf8")).toBe(before);
  expect(JSON.parse(readFileSync(join(f.dir, "runner-pending.json"), "utf8"))).toEqual(f.pending);
  expect(existsSync(join(f.dir, "writes"))).toBe(false);
  expect(existsSync(join(f.dir, "unexpected"))).toBe(false);
  writeFileSync(f.spec, f.accepted + "\n## 最终状态\n- REQ-1 交付情况已记录。\n- AC-1 已验证，证据见报告。\n");
  const recovered = Bun.spawnSync(f.command, { env: f.env });
  expect(recovered.exitCode, recovered.stderr.toString()).toBe(0);
  expect(recovered.stdout.toString()).toContain('"event":"issue_finalized"');
  expect(JSON.parse(readFileSync(f.statePath, "utf8")).stage).toBe("report");
  expect(readFileSync(join(f.dir, "writes"), "utf8").trim()).toBe("edit");
});

test("resident final-Spec wait stays alive, deduplicates across restart and resumes the same task", async () => {
  const f = fixture();
  put(join(f.dir, "runner.json"), { ...f.config, question_router_enabled: true });
  writeFileSync(f.spec, f.accepted.replace("做X", "做Y") + "\n## 最终状态\n已交付\n");
  const before = readFileSync(f.statePath, "utf8");
  const waitFor = async (check: () => boolean) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) { if (check()) return; await Bun.sleep(25); }
    throw new Error("bounded fixture observation timed out");
  };
  const run = () => Bun.spawn(f.command, { env: f.env, stdout: "pipe", stderr: "pipe" });
  const checks = () => existsSync(join(f.dir, "checks")) ? readFileSync(join(f.dir, "checks"), "utf8").trim().split("\n").length : 0;
  let child = run();
  try {
    await waitFor(() => existsSync(join(f.dir, "runner-wait-notice.json")) && JSON.parse(readFileSync(join(f.dir, "runner-wait-notice.json"), "utf8")).transport_started === true);
    const firstChecks = checks(); await waitFor(() => checks() >= firstChecks + 3);
    expect(child.exitCode).toBeNull();
    const waits = listNotifications(f.dir).filter(x => x.kind === "wait" && x.source?.reason === "final_spec_invalid");
    expect(waits).toHaveLength(1); expect(waits[0].status).toBe("pending");
    acknowledgeNotification(f.dir, { run: "run_test", id: waits[0].id, instance_id: waits[0].instance_id, coordinator: "term_coordinator" });
    expect(readFileSync(join(f.dir, "sends"), "utf8").trim().split("\n")).toHaveLength(1);
    expect(readFileSync(f.statePath, "utf8")).toBe(before);
    expect(JSON.parse(readFileSync(join(f.dir, "runner-pending.json"), "utf8"))).toEqual(f.pending);
    child.kill(); await child.exited;
    const restartChecks = checks(); child = run(); await waitFor(() => checks() >= restartChecks + 3);
    expect(child.exitCode).toBeNull();
    const restored = listNotifications(f.dir).filter(x => x.kind === "wait" && x.source?.reason === "final_spec_invalid");
    expect(restored).toHaveLength(1); expect(restored[0]).toMatchObject({ id: waits[0].id, instance_id: waits[0].instance_id, status: "received" });
    expect(readFileSync(join(f.dir, "sends"), "utf8").trim().split("\n")).toHaveLength(1);
    // The active fixture receives control data only by atomic rename.
    writeFileSync(`${f.spec}.tmp`, f.accepted + "\n## 最终状态\n- AC-1 已验证，边界见报告。\n"); renameSync(`${f.spec}.tmp`, f.spec);
    await waitFor(() => JSON.parse(readFileSync(f.statePath, "utf8")).stage === "report" &&
      JSON.parse(readFileSync(join(f.dir, "runner-pending.json"), "utf8")).accepted === true);
    expect(JSON.parse(readFileSync(join(f.dir, "runner-pending.json"), "utf8")).accepted).toBe(true);
    expect(readFileSync(join(f.dir, "writes"), "utf8").trim()).toBe("edit");
    expect(existsSync(join(f.dir, "unexpected"))).toBe(false);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});


test.each(["missing", "no_docs"])("final Spec %s cannot be linked as an approved status appendix", kind => {
  const f = fixture();
  const state = JSON.parse(readFileSync(f.statePath, "utf8"));
  if (kind === "missing") delete state.artifacts.spec;
  else { state.history = []; writeFileSync(f.spec, f.accepted + "\n## 最终状态\n- AC-1 已交付\n"); }
  put(f.statePath, state);
  const r = Bun.spawnSync(f.command, { env: f.env });
  expect(r.exitCode, r.stderr.toString()).toBe(0);
  expect(JSON.parse(readFileSync(join(f.dir, "runner-mode.json"), "utf8")).reason).toBe("final_spec_invalid");
  expect(existsSync(join(f.dir, "writes"))).toBe(false);
});
