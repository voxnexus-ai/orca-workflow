import { expect, test } from "bun:test";
import { cpSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { unlockStaleRun } from "../scripts/workflow-run-lock";
import { listNotifications, ensureNotification, notifyNotification } from "../scripts/workflow-notification";

test("fast mode dispatches Plan and R&D repairs without requiring omitted quality stages", () => {
  const preparedTask = (stage: string) => {
    const dir = mkdtempSync(join(tmpdir(), `workflow-runner-fast-${stage}-`));
    const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
    const initialized = Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "fixture request",
      "--development-mode", "fast", "--development-mode-source", "user explicitly chose fast fixture"]);
    expect(initialized.exitCode, initialized.stderr.toString()).toBe(0);
    const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
    state.stage = stage; state.repo_path = dir;
    if (stage !== "plan") fixtureOrigin(dir);
    for (const name of ["spec", "plan"]) {
      const path = join(dir, `${name}.md`); writeFileSync(path, name === "spec" ? "REQ-1 fixture\nAC-1 fixture\n" : "T1 fixture implementation and affected tests\n");
      state.artifacts[name] = { path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
    }
    writeFileSync(statePath, JSON.stringify(state));
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: dir, poll_seconds: 1, worker_agent: "codex" }));
    // The runtime prepares the real dispatch; this adapter denies external delivery of the fixture task.
    const denied = join(dir, "deny-dispatch");
    writeFileSync(denied, `#!/bin/sh\nif [ -f '${join(dir, "runner-pending.json")}' ]; then cp '${join(dir, "runner-pending.json")}' '${join(dir, "pending-at-dispatch.json")}'; fi\nexit 1\n`);
    chmodSync(denied, 0o755);
    const dispatched = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: denied } });
    expect(existsSync(join(dir, "tasks")), dispatched.stderr.toString()).toBe(true);
    const files = readdirSync(join(dir, "tasks")); expect(files.length).toBe(1);
    if (stage === "test_fix")
      expect(JSON.parse(readFileSync(join(dir, "pending-at-dispatch.json"), "utf8")).started_tree).toMatch(/^[0-9a-f]{40}$/);
    return readFileSync(join(dir, "tasks", files[0]), "utf8");
  };
  const plan = preparedTask("plan");
  // The fast mode keeps one code review and drops the real-environment check and the documents stages.
  for (const omitted of ["real end-to-end verification", "independent test acceptance", "independent docs review", "update of the project functional spec"])
    expect(plan).not.toContain(omitted);
  expect(plan).toContain("independent Codex+Claude review");
  expect(plan).toContain("templates/plan-note.md");
  expect(plan).toContain("affected module tests owned by R&D");
  const implementation = preparedTask("implement"), repair = preparedTask("test_fix");
  expect(implementation).toContain("unit_results");
  expect(repair).toContain("unit_results");
  expect(repair).toContain("QA is omitted");
  expect(repair).not.toContain("The real-environment check failed (its evidence is in e2e_results)");
}, 300_000);
import { hasOutstandingMail } from "../scripts/workflow-mail-watch";
import { dirtyFingerprints } from "../scripts/workflow-parallel";
import { verifyWorkerTests } from "../scripts/workflow-worker-verification";
import { worktreeTree } from "../scripts/workflow-git";

function protectedReceipt(dir: string, file: string, terminal: string, task: string, agent: string, worktree = dir) {
  const path = join(dir, file);
  writeFileSync(path, JSON.stringify({ run: "run_test", worktree: `path:${worktree}`, terminal, task, turn_started: true,
    worker_launch: { kind: "exec", agent, terminal, worktree_path: worktree, process_incarnation: "pty:launch1", ready: { satisfied: true, status: "running" } } }));
  return path;
}

function fixtureOrigin(repo: string) {
  const git = (...args: string[]) => { const result = Bun.spawnSync(["git", "-C", repo, ...args]); expect(result.exitCode, result.stderr.toString()).toBe(0); return result.stdout.toString().trim(); };
  if (Bun.spawnSync(["git", "-C", repo, "rev-parse", "--verify", "HEAD"]).exitCode !== 0) {
    git("init", "-q"); git("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "fixture base");
  }
  if (git("remote").split("\n").includes("origin")) return;
  const origin = mkdtempSync(join(tmpdir(), "workflow-runner-fixture-origin-"));
  expect(Bun.spawnSync(["git", "init", "--bare", "-q", "-b", "main", origin]).exitCode).toBe(0);
  git("remote", "add", "origin", origin); git("push", "-q", "origin", "HEAD:main"); git("fetch", "-q", "origin"); git("remote", "set-head", "origin", "main");
}

// The version workflowctl tree-sha reports, read here without starting it where the repository has a commit.
function deliveryVersion(dir: string, repo: string) {
  try { return worktreeTree(repo); } catch { /* no commit yet: the state machine's own answer */ }
  const version = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflowctl.ts"), "tree-sha", "--run-dir", dir]);
  expect(version.exitCode, version.stderr.toString()).toBe(0);
  return version.stdout.toString().trim();
}

// These reports are test fixtures unless the caller supplies output from an actual command.
function workerVerificationFixture(dir: string, repo: string, raw = "fixture: 1 test, 0 failures\n", values: Record<string, any> = {}) {
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  const tree = deliveryVersion(dir, repo);
  const log = join(dir, "worker-tests.log"), file = join(dir, "worker-unit.json");
  writeFileSync(log, raw);
  const check = { status: "fresh", command: "fixture command (not executed)", cwd: repo, tested_tree: tree,
    exit_code: 0, failed_tests: 0, tests_run: 1, evidence: log,
    evidence_sha256: createHash("sha256").update(readFileSync(log)).digest("hex"), ...values };
  writeFileSync(file, JSON.stringify({ tree_sha256: tree, exit_code: check.exit_code, failed_tests: check.failed_tests, tests_run: check.tests_run, checks: [check] }));
  return file;
}

// Project documents that pass the structure check (the templates filled in), for a docs_update hand-in.
function docsFixture(repo: string) {
  mkdirSync(join(repo, "docs", "iterations"), { recursive: true });
  const artifacts = { functional_spec: join(repo, "docs", "functional-spec.html"), project_design: join(repo, "docs", "design.html"), related_docs: join(repo, "docs", "iteration.md"), changelog: join(repo, "CHANGELOG.md") };
  for (const path of [artifacts.related_docs, artifacts.changelog, join(repo, "docs", "iterations", "spec.md")]) writeFileSync(path, "doc\n");
  const templates = resolve(import.meta.dir, "../templates");
  const fill = (name: string) => readFileSync(join(templates, name), "utf8").replace(/\{\{模块英文名\}\}/g, "example")
    .replace(/\{\{YYYY-MM-DD\}\}/g, "2026-09-29").replace(/href="\{\{[^}]*\}\}"/g, 'href="iterations/spec.md"').replace(/\{\{[^}]*\}\}/g, "已核实的内容");
  cpSync(join(templates, "assets"), join(repo, "docs", "assets"), { recursive: true });
  writeFileSync(artifacts.functional_spec, fill("project-functional-spec.html")); writeFileSync(artifacts.project_design, fill("project-design.html"));
  return artifacts;
}

function recordWorkerFixture(dir: string, repo: string) {
  const path = workerVerificationFixture(dir, repo);
  // Model evidence already accepted from the responsible R&D worker, not an extra output of create_pr/docs.
  const report = JSON.parse(readFileSync(path, "utf8"));
  expect(verifyWorkerTests(path, report.tree_sha256).tests_run).toBe(1);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.artifacts.unit_results = { path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
  writeFileSync(statePath, JSON.stringify(state));
  const verifiedPath = join(dir, "verified-trees.json"), old = existsSync(verifiedPath) ? JSON.parse(readFileSync(verifiedPath, "utf8")) : {};
  writeFileSync(verifiedPath, JSON.stringify({ ...old, unit_tree: JSON.parse(readFileSync(path, "utf8")).tree_sha256, unit_evidence: path }));
  return path;
}

function legacyUnitFixture() {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-legacy-evidence-")), repo = join(dir, "repo");
  mkdirSync(repo);
  expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]).exitCode).toBe(0);
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "request"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json"), plan = join(dir, "plan.md"); writeFileSync(plan, "approved fixture plan\n");
  const state = JSON.parse(readFileSync(statePath, "utf8")), sha256 = createHash("sha256").update(readFileSync(plan)).digest("hex");
  state.stage = "unit_verify"; state.artifacts.plan = { path: plan, sha256 }; state.artifacts.spec = { path: plan, sha256 };
  state.artifacts.approval = { path: plan, sha256, binds: { plan: sha256, spec: sha256 } };
  writeFileSync(statePath, JSON.stringify(state));
  const marker = join(dir, "runner-command-executed"), calls = join(dir, "orca-calls"), fake = join(dir, "fake-orca");
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo,
    poll_seconds: 1, unit_command: `touch '${marker}'` }));
  writeFileSync(fake, `#!/bin/sh\necho "$*" >> '${calls}'\nif [ "$1 $2" = "orchestration task-list" ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_unit","run_id":"run_test","created_by_terminal_handle":"term_coordinator","dispatch_id":"ctx_unit","assignee_handle":"term_worker","status":"completed","result":"{\\\"outcome\\\":\\\"succeeded\\\",\\\"reportedBy\\\":\\\"term_worker\\\"}"}]}}'; exit 0; fi\nif [ "$1 $2" = "orchestration dispatch-show" ]; then echo '{"ok":true,"result":{"dispatch":{"id":"ctx_unit","run_id":"run_test","task_id":"task_unit","creator_handle":"term_coordinator","assignee_handle":"term_worker"}}}'; exit 0; fi\nexit 99\n`);
  chmodSync(fake, 0o755);
  const handoff = join(dir, "handoff.json"), receipt = protectedReceipt(dir, "receipt.json", "term_worker", "task_unit", "codex", repo);
  const pending = { stage: "unit_verify", handoff, dispatch_receipt: receipt, task: "task_unit", terminal: "term_worker", phase: "dispatched", sent_at: new Date().toISOString() };
  const handIn = (artifacts: object, outcome = "pass") => {
    writeFileSync(handoff, JSON.stringify({ stage: "unit_verify", outcome, artifacts, summary: "worker evidence" }));
    writeFileSync(join(dir, "runner-pending.json"), JSON.stringify(pending));
  };
  const resume = (...args: string[]) => Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir, ...args], { env: { ...process.env, ORCA_ADE_BIN: fake } });
  return { dir, repo, ctl, statePath, marker, calls, handoff, receipt, pending, handIn, resume };
}

test.each(["report", "source", "test", "build", "legacy", "invalid", "sent_back", "implement"])("report correction preserves the repair scope and carried QA only with unchanged inputs (%s)", kind => {
  const f = legacyUnitFixture();
  fixtureOrigin(f.repo);
  const state = JSON.parse(readFileSync(f.statePath, "utf8"));
  const stage = kind === "implement" ? "implement" : "test_fix";
  state.stage = stage;
  // A real repair already exists after the last independent review; this Task only corrects its report.
  const reviewed = deliveryVersion(f.dir, f.repo);
  writeFileSync(join(f.repo, "repair.test.ts"), "export const repaired = true;\n");
  const started = deliveryVersion(f.dir, f.repo);
  const spec = state.artifacts.spec.path;
  writeFileSync(spec, "REQ-1 repair\nAC-1 old repair\nAC-2 another affected behavior\n");
  for (const key of ["spec", "plan", "approval"]) state.artifacts[key].sha256 = fileSha(spec);
  state.artifacts.approval.binds = { spec: fileSha(spec), plan: fileSha(spec) };
  writeFileSync(f.statePath, JSON.stringify(state));
  writeFileSync(join(f.dir, "verified-trees.json"), JSON.stringify({ unit_tree: started, review_tree: reviewed }));
  const prior = join(f.dir, "prior-e2e.md"); writeFileSync(prior, "AC-1 still needs validation after the old repair.\n");
  const scope = { reason: "bug_fix", key: "old-repair", acs: ["AC-1"], modules: ["app"], files: ["repair.test.ts"], docs: false,
    why: "old repair is still awaiting independent review", paths: ["repair.test.ts"], base: reviewed, previous: { e2e_results: prior }, at: "original" };
  const scopePath = join(f.dir, "scope.json"); writeFileSync(scopePath, JSON.stringify(scope));
  const original = workerVerificationFixture(f.dir, f.repo);
  const originalReport = JSON.parse(readFileSync(original, "utf8"));
  const originalPath = join(f.dir, "original-unit.json"); writeFileSync(originalPath, JSON.stringify(originalReport));
  const changed = { source: "app.ts", test: "new.test.ts", build: "bunfig.toml", sent_back: "app.ts" }[kind];
  if (changed) writeFileSync(join(f.repo, changed), kind === "build" ? "[test]\ntimeout = 30000\n" : "export const newInput = true;\n");
  // A repository report also changes the Git tree, while leaving the executable inputs untouched.
  mkdirSync(join(f.repo, "docs")); writeFileSync(join(f.repo, "docs", "validation.md"), "Old checks were carried, not freshly run.\n");
  let retryStart: string | undefined;
  if (kind === "sent_back") {
    const fake = join(f.dir, "fake-orca"), snapshot = join(f.dir, "retry-pending.json");
    writeFileSync(fake, readFileSync(fake, "utf8").replace("#!/bin/sh\n", `#!/bin/sh\nif [ -f '${join(f.dir, "runner-pending.json")}' ]; then cp '${join(f.dir, "runner-pending.json")}' '${snapshot}'; fi\n`));
    writeFileSync(f.handoff, JSON.stringify({ stage, outcome: stage === "implement" ? "done" : "other_change", artifacts: { unit_results: original } }));
    writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ ...f.pending, stage, started_tree: started }));
    const refused = f.resume();
    expect(refused.stdout.toString()).toContain('"event":"handoff_sent_back"');
    expect(refused.stdout.toString()).not.toContain('"event":"scope_recorded"');
    expect(JSON.parse(readFileSync(scopePath, "utf8"))).toEqual(scope);
    retryStart = JSON.parse(readFileSync(snapshot, "utf8")).started_tree;
  }
  const corrected = { ...originalReport, tree_sha256: deliveryVersion(f.dir, f.repo), tests_run: 0,
    checks: originalReport.checks.map((check: any) => ({ ...check, status: "carried", source: originalPath,
      applicability: "Original repair checks retain their actual version and logs; no commands reran during report correction." })) };
  writeFileSync(original, JSON.stringify(corrected));
  writeFileSync(f.handoff, JSON.stringify({ stage, outcome: stage === "implement" ? "done" : "other_change", artifacts: { unit_results: original, ...(stage === "implement" ? { implementation: spec } : {}) }, summary: "Only corrected the report, no source changes." }));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ ...f.pending, stage,
    ...(kind === "legacy" ? {} : { started_tree: kind === "invalid" ? "0".repeat(40) : kind === "sent_back" ? retryStart : started }) }));
  mkdirSync(join(f.dir, "handoffs"), { recursive: true });
  const evidence = join(f.dir, "current-e2e.md"); writeFileSync(evidence, "AC-1 checked; unchanged criteria retain their original evidence.\n");
  const carried = join(f.dir, "handoffs", "carried-e2e_verify.json");
  writeFileSync(carried, JSON.stringify({ stage: "e2e_verify", outcome: "pass", artifacts: { e2e_results: evidence } }));
  const mark = createHash("sha256").update(JSON.stringify({ acs: ["AC-1"], modules: ["app"], files: ["repair.test.ts"], docs: false })).digest("hex");
  writeFileSync(join(f.dir, "carried-mark.json"), JSON.stringify({ stage: "e2e_verify", task_stage: "test_fix", reach: mark, contract: { qa_self_fix: true } }));
  const run = () => Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", f.dir], {
    env: { ...process.env, ORCA_ADE_BIN: join(f.dir, "fake-orca"), ORCA_WORKFLOW_JUDGE_ANSWER: JSON.stringify({ acs: ["AC-2"], modules: ["new"], files: ["app.ts"], docs: false, reason: "cumulative inputs affect more" }) } });
  const result = run(), output = result.stdout.toString() + result.stderr.toString();
  expect(output).toContain(`"event":"accepted","stage":"${stage}"`);
  if (kind === "report") {
    expect(output).not.toContain('"event":"scope_recorded"');
    expect(output).not.toContain("carried_hand_in_not_used");
    expect(output).toContain('"event":"accepted_with_previous","stage":"e2e_verify"');
    expect(JSON.parse(readFileSync(scopePath, "utf8"))).toEqual(scope);
    const after = JSON.parse(readFileSync(f.statePath, "utf8"));
    expect(after.stage).toBe("code_review"); // The historical repair still needs its independent review.
    expect(after.artifacts.e2e_results.path).toBe(evidence);
    expect(JSON.parse(readFileSync(join(f.dir, "verified-trees.json"), "utf8")).review_tree).toBe(reviewed);
    const accepted = JSON.parse(readFileSync(after.artifacts.unit_results.path, "utf8"));
    expect(accepted.tests_run).toBe(0);
    expect(accepted.checks[0]).toEqual({ ...originalReport.checks[0], status: "carried", source: originalPath, applicability: corrected.checks[0].applicability });
    const again = run();
    expect(again.stdout.toString() + again.stderr.toString()).not.toContain('"event":"scope_recorded"');
    expect(JSON.parse(readFileSync(scopePath, "utf8"))).toEqual(scope);
  } else {
    expect(output).toContain('"event":"scope_recorded"');
    if (stage === "test_fix") expect(output).toContain("carried_hand_in_not_used");
    const after = JSON.parse(readFileSync(scopePath, "utf8"));
    expect(after.acs).toEqual(["AC-1", "AC-2"]);
    expect(after.paths).toContain("repair.test.ts");
    if (changed) expect(after.paths).toContain(changed);
    if (stage === "test_fix") expect(existsSync(carried)).toBe(false);
  }
});

test("an unavailable agent judgment holds the original handoff until coordinator override and release", () => {
  const f = legacyUnitFixture(), state = JSON.parse(readFileSync(f.statePath, "utf8"));
  state.stage = "test_fix"; writeFileSync(f.statePath, JSON.stringify(state));
  const baseline = workerVerificationFixture(f.dir, f.repo);
  const tree = JSON.parse(readFileSync(baseline, "utf8")).tree_sha256;
  writeFileSync(join(f.dir, "verified-trees.json"), JSON.stringify({ unit_tree: tree, review_tree: tree }));
  writeFileSync(join(f.repo, "app.ts"), "export const changed = true;\n");
  const unit = workerVerificationFixture(f.dir, f.repo);
  writeFileSync(f.handoff, JSON.stringify({ stage: "test_fix", outcome: "other_change", artifacts: { unit_results: unit } }));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ ...f.pending, stage: "test_fix" }));
  const run = () => Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", f.dir],
    { env: { ...process.env, ORCA_ADE_BIN: join(f.dir, "fake-orca"), ORCA_WORKFLOW_JUDGE_ANSWER: "{}" } });
  const paused = run(), output = paused.stdout.toString() + paused.stderr.toString();
  expect(output).toContain('"event":"agent_judgment_pending"');
  expect(JSON.parse(readFileSync(f.statePath, "utf8")).stage).toBe("test_fix");
  expect(existsSync(f.handoff)).toBe(true);
  expect(JSON.parse(readFileSync(join(f.dir, "runner-pending.json"), "utf8")).accepted).not.toBe(true);
  const reading = join(f.dir, "coordinator-reading.json");
  writeFileSync(reading, JSON.stringify({ acs: [], modules: ["app"], files: ["app.ts"], docs: false, reason: "no acceptance criteria changed" }));
  const decide = (...args: string[]) => Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-coordinator.ts"), "decide", "--run-dir", f.dir,
    "--expected-version", createHash("sha256").update(readFileSync(f.statePath)).digest("hex"), "--observation", "inspected the change and evidence", "--reason", "agent has no executable answer", "--verify", "current change", ...args]);
  // A coordinator's narrowed answer without its executable scope must keep this same handoff on hold.
  const incomplete = decide("--decision-id", "incomplete-reach", "--action", "override", "--target-stage", "test_fix", "--point", "reach", "--answer", "narrowed");
  expect(incomplete.exitCode, incomplete.stderr.toString()).toBe(0);
  expect(decide("--decision-id", "release-incomplete", "--action", "release").exitCode).toBe(0);
  const stillHeld = run(), heldOutput = stillHeld.stdout.toString() + stillHeld.stderr.toString();
  expect(heldOutput).toContain('"event":"agent_judgment_pending"');
  expect(JSON.parse(readFileSync(f.statePath, "utf8")).stage).toBe("test_fix");
  expect(existsSync(join(f.dir, "whole-round-pending.json"))).toBe(false);
  const resultRecords = readdirSync(join(f.dir, "decision-results")).map(name => JSON.parse(readFileSync(join(f.dir, "decision-results", name), "utf8")));
  expect(resultRecords.some(item => item.result.source === "incomplete-reach" && item.result.unavailable === true)).toBe(true);
  expect(resultRecords.some(item => item.result.source === "incomplete-reach" && item.result.action === "narrow")).toBe(false);

  const override = decide("--decision-id", "override-reach", "--action", "override", "--target-stage", "test_fix", "--point", "reach", "--answer", "narrowed", "--reading", reading);
  expect(override.exitCode, override.stderr.toString()).toBe(0);
  const release = decide("--decision-id", "release-reach", "--action", "release");
  expect(release.exitCode, release.stderr.toString()).toBe(0);
  const resumed = run(), resumedOutput = resumed.stdout.toString() + resumed.stderr.toString();
  expect(resumedOutput).toContain('"event":"coordinator_judgment_used"');
  expect(resumedOutput).toContain('"event":"accepted","stage":"test_fix"');
  expect(JSON.parse(readFileSync(f.statePath, "utf8")).stage).toBe("e2e_verify");
  expect(existsSync(join(f.dir, "coordinator-hold.json"))).toBe(false);
  expect(existsSync(join(f.dir, "decision-results"))).toBe(true);
  const reporting = JSON.parse(readFileSync(f.statePath, "utf8")); reporting.stage = "report";
  writeFileSync(f.statePath, JSON.stringify(reporting)); f.resume();
  const facts = readFileSync(join(f.dir, "delivery", "report-facts.md"), "utf8");
  expect(facts.split("\n").find(line => line.includes("incomplete-reach"))).toContain("未采用");
  expect(facts.split("\n").find(line => line.includes("override-reach"))).toContain("已采用");

});

test("binary changes and an earlier whole-round marker do not replace the agent's impact judgment", () => {
  const f = legacyUnitFixture(), state = JSON.parse(readFileSync(f.statePath, "utf8"));
  state.stage = "test_fix"; writeFileSync(f.statePath, JSON.stringify(state));
  const baseline = JSON.parse(readFileSync(workerVerificationFixture(f.dir, f.repo), "utf8")).tree_sha256;
  writeFileSync(join(f.dir, "verified-trees.json"), JSON.stringify({ review_tree: baseline, unit_tree: baseline }));
  writeFileSync(join(f.dir, "whole-round-pending.json"), JSON.stringify({ reason: "earlier choice" }));
  writeFileSync(join(f.repo, "fixture.bin"), Buffer.from([0, 255, 1, 0]));
  const unit = workerVerificationFixture(f.dir, f.repo);
  writeFileSync(f.handoff, JSON.stringify({ stage: "test_fix", outcome: "other_change", artifacts: { unit_results: unit } }));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ ...f.pending, stage: "test_fix" }));
  const r = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", f.dir],
    { env: { ...process.env, ORCA_ADE_BIN: join(f.dir, "fake-orca"),
      ORCA_WORKFLOW_JUDGE_ANSWER: JSON.stringify({ acs: [], files: ["fixture.bin"], modules: ["fixture"], docs: false, reason: "agent assessed this data's role" }) } });
  expect(r.stdout.toString() + r.stderr.toString()).toContain('"event":"scope_recorded"');
  expect(JSON.parse(readFileSync(join(f.dir, "scope.json"), "utf8"))).toMatchObject({ acs: [], modules: ["fixture"], docs: false });
  expect(existsSync(join(f.dir, "whole-round-pending.json"))).toBe(false);
});

test("resume refuses a dispatching reservation and never creates another Orca Task", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-reservation-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const init = Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "one-line request"]);
  expect(init.exitCode, init.stderr.toString()).toBe(0);
  const marker = join(dir, "orca-was-called");
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh\ntouch '${marker}'\nexit 99\n`);
  chmodSync(fakeOrca, 0o755);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_test", worktree: dir, poll_seconds: 1 }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "spec", handoff: join(dir, "handoff.json"), task_file: join(dir, "task.txt"), sent_at: new Date().toISOString(), phase: "dispatching" }));
  const resume = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca } });
  expect(resume.exitCode).toBe(1);
  expect(resume.stderr.toString()).toContain("dispatch outcome unknown");
  expect(existsSync(marker)).toBe(false);
  expect(JSON.parse(readFileSync(join(dir, "runner-pending.json"), "utf8")).phase).toBe("dispatching");
});

test("a dispatch that never reached Orca is dispatched again instead of stopping for inspection", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-never-dispatched-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "one-line request"]).exitCode).toBe(0);
  const calls = join(dir, "calls");
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh\necho "$1 $2" >> '${calls}'\necho '{"ok":false,"error":{"code":"runtime_unavailable","message":"runtime_unavailable"}}'\n`);
  chmodSync(fakeOrca, 0o755);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_test", worktree: dir, poll_seconds: 1 }));
  const receipt = join(dir, "old-receipt.json");
  writeFileSync(receipt, JSON.stringify({ run: "run_test", from: "term_test", worktree: `path:${dir}`, terminal: null, state: "failed_needs_inspection",
    error: 'terminal create: {"code":"runtime_unavailable","message":"runtime_unavailable"}' }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "spec", handoff: join(dir, "handoff.json"), task_file: join(dir, "task.txt"),
    sent_at: new Date().toISOString(), phase: "dispatching", dispatch_receipt: receipt }));
  const resume = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca, ORCA_WORKFLOW_OUTAGE_WAITS_SECONDS: "0,0" } });
  // The old reservation is dropped and the stage is dispatched again; Orca is still down, so that attempt
  // also never reaches it. The runner waits and tries again by itself, and says so only once its waits are used up.
  expect(resume.exitCode).toBe(1);
  expect(resume.stdout.toString()).toContain("dispatch_cleared");
  expect(resume.stdout.toString().split("\n").filter(line => line.includes('"event":"orca_outage_retry"'))).toHaveLength(2);
  expect(resume.stderr.toString()).toContain("dispatch did not happen");
  expect(readFileSync(calls, "utf8").split("\n").filter(line => line === "terminal create")).toHaveLength(3);
  expect(readFileSync(calls, "utf8")).not.toContain("orchestration task-create");
  expect(existsSync(join(dir, "runner-pending.json"))).toBe(false);
});

test("an old reservation without a receipt is dispatched again only after the coordinator confirms no worker", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-confirm-undispatched-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "one-line request"]).exitCode).toBe(0);
  const calls = join(dir, "calls");
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh\necho "$1 $2" >> '${calls}'\necho '{"ok":false,"error":{"code":"runtime_unavailable","message":"runtime_unavailable"}}'\n`);
  chmodSync(fakeOrca, 0o755);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_test", worktree: dir, poll_seconds: 1 }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "spec", handoff: join(dir, "handoff.json"), task_file: join(dir, "task.txt"), sent_at: new Date().toISOString(), phase: "dispatching" }));
  const env = { ...process.env, ORCA_ADE_BIN: fakeOrca };
  const plain = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env });
  expect(plain.stderr.toString()).toContain("--confirm-no-worker");
  expect(existsSync(calls)).toBe(false);
  const confirmed = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir, "--confirm-no-worker"], { env });
  expect(confirmed.stdout.toString()).toContain("dispatch_cleared");
  expect(readFileSync(calls, "utf8")).toContain("terminal create");
});

test("a dispatch that may have made a Task is not sent again until the coordinator confirms no worker", () => {
  const cases = [
    { terminal: "term_new", error: "orchestration task-create: timed out" },
    { terminal: "term_new", error: 'orchestration task-create: {"code":"runtime_unavailable","message":"runtime_unavailable"}' },
    { terminal: "term_new", task: "task_made", error: "orchestration dispatch: timed out" },
  ];
  for (const failure of cases) {
    const dir = mkdtempSync(join(tmpdir(), "workflow-runner-maybe-dispatched-"));
    const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
    const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
    expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "one-line request"]).exitCode).toBe(0);
    const calls = join(dir, "calls");
    const fakeOrca = join(dir, "fake-orca");
    writeFileSync(fakeOrca, `#!/bin/sh\necho "$1 $2" >> '${calls}'\necho '{"ok":false,"error":{"code":"runtime_unavailable","message":"runtime_unavailable"}}'\n`);
    chmodSync(fakeOrca, 0o755);
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_test", worktree: dir, poll_seconds: 1 }));
    const receipt = join(dir, "receipt.json");
    writeFileSync(receipt, JSON.stringify({ run: "run_test", from: "term_test", worktree: `path:${dir}`, state: "failed_needs_inspection", ...failure }));
    writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "spec", handoff: join(dir, "handoff.json"), task_file: join(dir, "task.txt"),
      sent_at: new Date().toISOString(), phase: "dispatching", dispatch_receipt: receipt }));
    const env = { ...process.env, ORCA_ADE_BIN: fakeOrca };
    const plain = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env });
    expect(plain.exitCode).toBe(1);
    expect(plain.stderr.toString()).toContain("--confirm-no-worker");
    expect(existsSync(calls)).toBe(false);
    expect(existsSync(join(dir, "runner-pending.json"))).toBe(true);
    const confirmed = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir, "--confirm-no-worker"], { env });
    expect(confirmed.stdout.toString()).toContain("dispatch_cleared");
    expect(readFileSync(calls, "utf8")).toContain("terminal create");
  }
});

test("a package whose dispatch never reached Orca goes back to pending and is dispatched again", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-package-undispatched-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "baseline"]).exitCode).toBe(0);
  const plan = join(dir, "plan.md");
  writeFileSync(plan, `\`\`\`workflow-work-packages\n${JSON.stringify({ version: 1, integration_owner: "coordinator", tasks: [
    { id: "TASK-01", description: "API", depends_on: [], owned_paths: ["api.py"], validation: ["check"] },
    { id: "TASK-02", description: "UI", depends_on: [], owned_paths: ["ui.py"], validation: ["check"] },
  ] })}\n\`\`\`\n`);
  const digest = createHash("sha256").update(readFileSync(plan)).digest("hex");
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "request", stage: "implement", repo_path: repo, artifacts: { plan: { path: plan, sha256: digest } } }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
  const calls = join(dir, "calls");
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh\necho "$1 $2" >> '${calls}'\necho '{"ok":false,"error":{"code":"runtime_unavailable","message":"runtime_unavailable"}}'\n`);
  chmodSync(fakeOrca, 0o755);
  const receipt = join(dir, "receipts", "TASK-01.json"); mkdirSync(dirname(receipt), { recursive: true });
  writeFileSync(receipt, JSON.stringify({ run: "run_test", from: "term_coordinator", worktree: `path:${repo}`, terminal: null, state: "failed_needs_inspection", error: "terminal create: timed out" }));
  writeFileSync(join(dir, "parallel-implementation.json"), JSON.stringify({ plan_sha256: digest, baseline_dirty: {}, packages: {
    "TASK-01": { id: "TASK-01", phase: "dispatching", handoff: join(dir, "h1.json"), task_file: join(dir, "t1.txt"), dispatch_receipt: receipt, sent_at: new Date().toISOString() },
    "TASK-02": { id: "TASK-02", phase: "completed", handoff: join(dir, "h2.json"), task_file: join(dir, "t2.txt"), dispatch_receipt: join(dir, "receipts", "TASK-02.json") } } }));
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca } });
  expect(result.stdout.toString()).toContain("dispatch_cleared");
  expect(result.stderr.toString()).toContain("TASK-01 dispatch did not happen");
  expect(readFileSync(calls, "utf8")).toContain("terminal create");
  const progress = JSON.parse(readFileSync(join(dir, "parallel-implementation.json"), "utf8"));
  expect(progress.packages["TASK-01"].phase).toBe("pending");
  expect(readdirSync(join(dir, "receipts")).some(name => name.startsWith("TASK-01.json.not-dispatched-"))).toBe(true);
});

test("second coordinator cannot resume the same live Run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-double-"));
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const owner = Bun.spawn([process.execPath, "-e", `const {acquireRunLock}=await import(${JSON.stringify(resolve(import.meta.dir, "../scripts/workflow-run-lock.ts"))});acquireRunLock(${JSON.stringify(dir)});setInterval(()=>{},1000);`], { stdout: "pipe", stderr: "pipe" });
  try {
    for (let i = 0; i < 1500 && !existsSync(join(dir, "runner.lock", "owner.json")); i++) await Bun.sleep(20);
    expect(existsSync(join(dir, "runner.lock", "owner.json"))).toBe(true);
    const second = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir]);
    expect(second.exitCode).toBe(1);
    expect(second.stderr.toString()).toContain("runner already locked");
  } finally {
    owner.kill(); await owner.exited;
    unlockStaleRun(dir, owner.pid);
    expect(existsSync(join(dir, "runner.lock"))).toBe(false);
  }
});

test("a dispatched Task without an observed agent turn stays reserved", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-no-turn-"));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "request", stage: "spec", repo_path: dir, artifacts: {} }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1, worker_agent: "codex" }));
  const fake = join(dir, "fake-orca"), capturedSpec = join(dir, "captured-spec");
  writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
  'terminal show') echo '{"ok":true,"result":{"terminal":{"handle":"term_worker","connected":true,"writable":true,"agentIdentity":"codex","worktreePath":"${dir}","ptyId":"pty","incarnationId":"launch1"}}}' ;;
  'terminal rename') echo '{"ok":true,"result":{}}' ;;
  'terminal wait') echo '{"ok":true,"result":{"wait":{"satisfied":true,"status":"running"}}}' ;;
  'terminal create') echo '{"ok":true,"result":{"terminal":{"handle":"term_worker","ptyId":"pty","incarnationId":"launch1"}}}' ;;
  'terminal read') echo '{"ok":true,"result":{"terminal":{"tail":["Ask Codex to do anything"]}}}' ;;
  'orchestration task-create') printf '%s' "$*" > '${capturedSpec}'; echo '{"ok":true,"result":{"task":{"id":"task_original"}}}' ;;
  'orchestration dispatch') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_original","assignee_handle":"term_worker"},"preamble":"task prompt"}}' ;;
  'terminal send') echo '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted"],"requestId":"request_original"}}}}' ;;
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_original","run_id":"run_test","created_by_terminal_handle":"term_coordinator","status":"dispatched","dispatch_id":"ctx_original","assignee_handle":"term_worker"}]}}' ;;
  'orchestration dispatch-show') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_original","run_id":"run_test","task_id":"task_original","creator_handle":"term_coordinator","assignee_handle":"term_worker"}}}' ;;
  *) exit 99 ;;
esac
`);
  chmodSync(fake, 0o755);
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_DISPATCH_RECEIPT_DIR: join(dir, "receipts"), ORCA_WORKFLOW_TURN_WAIT_SECONDS: "0" } });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("has not confirmed the original agent turn");
  // The investigation method is in the task itself; no outside skill is read.
  expect(readFileSync(capturedSpec, "utf8")).toContain("Investigate before writing, in three passes");
  expect(readFileSync(capturedSpec, "utf8")).not.toContain("skills/gstack-spec/SKILL.md");
  expect(readFileSync(capturedSpec, "utf8")).toContain("templates/requirements.md");
  expect(readFileSync(capturedSpec, "utf8")).toContain("do not create an Issue");
  const pending = JSON.parse(readFileSync(join(dir, "runner-pending.json"), "utf8"));
  expect(pending.phase).toBe("dispatching");
});

test("a reviewer is told to write its report outside the repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-review-path-"));
  writeFileSync(join(dir, "spec.md"), "spec\n");
  expect(Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflowctl.ts"), "init", "--run-dir", dir, "--request", "request"]).exitCode).toBe(0);
  const state = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
  state.stage = "spec_review"; state.repo_path = dir;
  state.artifacts.spec = { path: join(dir, "spec.md"), sha256: createHash("sha256").update("spec\n").digest("hex") };
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1, worker_agent: "codex" }));
  const fake = join(dir, "fake-orca"), capturedSpec = join(dir, "captured-spec");
  writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
  'terminal show') echo '{"ok":true,"result":{"terminal":{"handle":"term_worker","connected":true,"writable":true,"agentIdentity":"codex","worktreePath":"${dir}","ptyId":"pty","incarnationId":"launch1"}}}' ;;
  'terminal rename') echo '{"ok":true,"result":{}}' ;;
  'terminal wait') echo '{"ok":true,"result":{"wait":{"satisfied":true,"status":"running"}}}' ;;
  'terminal create') echo '{"ok":true,"result":{"terminal":{"handle":"term_worker","ptyId":"pty","incarnationId":"launch1"}}}' ;;
  'terminal read') echo '{"ok":true,"result":{"terminal":{"tail":["Ask Codex to do anything"]}}}' ;;
  'orchestration task-create') printf '%s' "$*" > '${capturedSpec}'; echo '{"ok":true,"result":{"task":{"id":"task_original"}}}' ;;
  'orchestration dispatch') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_original","assignee_handle":"term_worker"},"preamble":"task prompt"}}' ;;
  'terminal send') echo '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted"],"requestId":"request_original"}}}}' ;;
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_original","run_id":"run_test","created_by_terminal_handle":"term_coordinator","status":"dispatched","dispatch_id":"ctx_original","assignee_handle":"term_worker"}]}}' ;;
  'orchestration dispatch-show') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_original","run_id":"run_test","task_id":"task_original","creator_handle":"term_coordinator","assignee_handle":"term_worker"}}}' ;;
  *) exit 99 ;;
esac
`);
  chmodSync(fake, 0o755);
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_DISPATCH_RECEIPT_DIR: join(dir, "receipts"), ORCA_WORKFLOW_TURN_WAIT_SECONDS: "0" } });
  const [taskFile] = readdirSync(join(dir, "tasks")); // written before any Orca call
  const task = readFileSync(join(dir, "tasks", taskFile), "utf8");
  expect(task).toMatch(/reviews\/spec_review-\d+\.md/);
  expect(task).toContain("do not create, edit or delete any file inside the Git worktree");
  // A question may be answered by email hours later, so the worker keeps waiting instead of finishing on a guess.
  expect(task).toContain("A question has no deadline");
  expect(task).toContain("--resume");
});

test("a Run configured for Claude workers launches Claude terminals", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-claude-worker-"));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "request", stage: "spec", repo_path: dir, artifacts: {} }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1, worker_agent: "claude", container_sandbox_fallback: true }));
  const fake = join(dir, "fake-orca"), capturedSpec = join(dir, "captured-spec"), capturedCreate = join(dir, "captured-create");
  writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
  'terminal show') echo '{"ok":true,"result":{"terminal":{"handle":"term_worker","connected":true,"writable":true,"agentIdentity":"claude","worktreePath":"${dir}","ptyId":"pty","incarnationId":"launch1"}}}' ;;
  'terminal rename') echo '{"ok":true,"result":{}}' ;;
  'terminal wait') echo '{"ok":true,"result":{"wait":{"satisfied":true,"status":"running"}}}' ;;
  'terminal create') printf '%s' "$*" > '${capturedCreate}'; echo '{"ok":true,"result":{"terminal":{"handle":"term_worker","ptyId":"pty","incarnationId":"launch1"}}}' ;;
  'terminal read') echo '{"ok":true,"result":{"terminal":{"tail":["  ⏵⏵ bypass permissions on (shift+tab to cycle)"]}}}' ;;
  'orchestration task-create') printf '%s' "$*" > '${capturedSpec}'; echo '{"ok":true,"result":{"task":{"id":"task_original"}}}' ;;
  'orchestration dispatch') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_original","assignee_handle":"term_worker"},"preamble":"task prompt"}}' ;;
  'terminal send') echo '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted"],"requestId":"request_original"}}}}' ;;
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_original","run_id":"run_test","created_by_terminal_handle":"term_coordinator","status":"dispatched","dispatch_id":"ctx_original","assignee_handle":"term_worker"}]}}' ;;
  'orchestration dispatch-show') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_original","run_id":"run_test","task_id":"task_original","creator_handle":"term_coordinator","assignee_handle":"term_worker"}}}' ;;
  *) exit 99 ;;
esac
`);
  chmodSync(fake, 0o755);
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_DISPATCH_RECEIPT_DIR: join(dir, "receipts"), ORCA_WORKFLOW_TURN_WAIT_SECONDS: "0" } });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("has not confirmed the original agent turn");
  // Its own sub-agents run on the stage's Claude choice, set at launch rather than said in the brief.
  expect(readFileSync(capturedCreate, "utf8")).toContain("--command exec env CLAUDE_CODE_SUBAGENT_MODEL=opus claude --model opus --permission-mode bypassPermissions");
  expect(readFileSync(capturedCreate, "utf8")).not.toContain("--sandbox");
  // The investigation method is in the task itself; no outside skill is read.
  expect(readFileSync(capturedSpec, "utf8")).toContain("Investigate before writing, in three passes");
  expect(readFileSync(capturedSpec, "utf8")).not.toContain("skills/gstack-spec/SKILL.md");
});

test("resume confirms the original prompt request without redispatching", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-prompt-recover-"));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "request", stage: "spec", repo_path: dir, artifacts: {} }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1, worker_agent: "codex" }));
  const receipt = join(dir, "receipt.json");
  writeFileSync(receipt, JSON.stringify({ run: "run_test", from: "term_coordinator", worktree: `path:${dir}`, state: "send_outcome_unknown", task: "task_original", dispatch: "ctx_original", terminal: "term_original", request_id: "request_original", preamble: "exact original prompt", turn_started: false }));
  const pending = join(dir, "runner-pending.json");
  writeFileSync(pending, JSON.stringify({ stage: "spec", phase: "dispatching", handoff: join(dir, "handoff.json"), dispatch_receipt: receipt, task: "task_original", terminal: "term_original" }));
  const marker = join(dir, "retry-args"), duplicate = join(dir, "duplicate-task");
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
  'terminal rename') echo '{"ok":true,"result":{}}' ;;
  'terminal wait') echo '{"ok":true,"result":{"wait":{"satisfied":true,"status":"running"}}}' ;;
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_original","run_id":"run_test","created_by_terminal_handle":"term_coordinator","status":"dispatched","dispatch_id":"ctx_original","assignee_handle":"term_original"}]}}' ;;
  'orchestration dispatch-show') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_original","run_id":"run_test","task_id":"task_original","creator_handle":"term_coordinator","assignee_handle":"term_original"}}}' ;;
  'terminal send') printf '%s' "$*" > '${marker}'; echo '{"ok":true,"result":{"send":{"prompt":{"stages":["turn_started"]}}}}' ;;
  *) touch '${duplicate}'; exit 99 ;;
esac
`);
  chmodSync(fake, 0o755);
  // The Run's own one-second rest: the markers are read before the runner's next round asks Orca anything else.
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_WORKFLOW_POLL_MS: "1000" } });
  try {
    let recovered: any;
    for (let i = 0; i < 2000; i++) {
      await Bun.sleep(30);
      recovered = JSON.parse(readFileSync(pending, "utf8"));
      if (recovered.phase === "dispatched" || child.exitCode !== null) break;
    }
    expect(recovered.phase).toBe("dispatched");
    expect(readFileSync(marker, "utf8")).toContain("--retry-request request_original");
    expect(readFileSync(marker, "utf8")).toContain("--text exact original prompt");
    expect(JSON.parse(readFileSync(receipt, "utf8")).turn_started).toBe(true);
    expect(existsSync(duplicate)).toBe(false);
  } finally { child.kill(); await child.exited; }

});

test("a worker heartbeat on the Dispatch proves its turn started when the retained terminal gave no confirmation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-heartbeat-turn-"));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "request", stage: "spec", repo_path: dir, artifacts: {} }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1 }));
  const receipt = join(dir, "receipt.json");
  writeFileSync(receipt, JSON.stringify({ run: "run_test", from: "term_coordinator", worktree: `path:${dir}`, state: "send_outcome_unknown", task: "task_original", dispatch: "ctx_original", terminal: "term_original", request_id: "request_original", preamble: "exact original prompt", turn_started: false }));
  const pending = join(dir, "runner-pending.json");
  writeFileSync(pending, JSON.stringify({ stage: "spec", phase: "dispatching", handoff: join(dir, "handoff.json"), dispatch_receipt: receipt, task: "task_original", terminal: "term_original" }));
  const marker = join(dir, "retry-args"), duplicate = join(dir, "duplicate-task");
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
  'terminal rename') echo '{"ok":true,"result":{}}' ;;
  'terminal wait') echo '{"ok":true,"result":{"wait":{"satisfied":true,"status":"running"}}}' ;;
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_original","run_id":"run_test","created_by_terminal_handle":"term_coordinator","status":"dispatched","dispatch_id":"ctx_original","assignee_handle":"term_original"}]}}' ;;
  'orchestration dispatch-show') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_original","run_id":"run_test","task_id":"task_original","creator_handle":"term_coordinator","assignee_handle":"term_original","last_heartbeat_at":"2026-09-30T02:15:06Z"}}}' ;;
  'terminal send') printf '%s' "$*" > '${marker}'; echo '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted"]}}}}' ;;
  *) touch '${duplicate}'; exit 99 ;;
esac
`);
  chmodSync(fake, 0o755);
  // The Run's own one-second rest: the markers are read before the runner's next round asks Orca anything else.
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_WORKFLOW_POLL_MS: "1000" } });
  try {
    let recovered: any;
    for (let i = 0; i < 2000; i++) {
      await Bun.sleep(30);
      recovered = JSON.parse(readFileSync(pending, "utf8"));
      if (recovered.phase === "dispatched" || child.exitCode !== null) break;
    }
    expect(recovered.phase).toBe("dispatched");
    expect(existsSync(marker)).toBe(false); // nothing re-sent into a terminal whose agent is already working
    expect(JSON.parse(readFileSync(receipt, "utf8"))).toMatchObject({ turn_started: true, turn_evidence: "heartbeat 2026-09-30T02:15:06Z" });
    expect(existsSync(duplicate)).toBe(false);
  } finally { child.kill(); await child.exited; }
});

test("dispatch recovery rejects a Task created by another coordinator", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-wrong-creator-"));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "request", stage: "spec", repo_path: dir, artifacts: {} }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_expected", worktree: dir, poll_seconds: 1 }));
  const receipt = join(dir, "receipt.json");
  writeFileSync(receipt, JSON.stringify({ run: "run_test", from: "term_expected", worktree: `path:${dir}`,
    task: "task_original", dispatch: "ctx_original", terminal: "term_worker", state: "turn_started", turn_started: true }));
  const pending = join(dir, "runner-pending.json");
  writeFileSync(pending, JSON.stringify({ stage: "spec", phase: "dispatching", handoff: join(dir, "handoff.json"),
    dispatch_receipt: receipt, task: "task_original", terminal: "term_worker" }));
  const fake = join(dir, "fake-orca"), duplicate = join(dir, "duplicate-task");
  writeFileSync(fake, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_original","run_id":"run_test","created_by_terminal_handle":"term_other","status":"failed","result":"{\\"outcome\\":\\"failed\\",\\"reportedBy\\":\\"term_worker\\"}"}]}}'; exit 0; fi
if [ "$1 $2" = "orchestration dispatch-show" ]; then echo '{"ok":true,"result":{"dispatch":{"id":"ctx_original","run_id":"run_test","task_id":"task_original","creator_handle":"term_other","assignee_handle":"term_worker"}}}'; exit 0; fi
touch '${duplicate}'; exit 99
`);
  chmodSync(fake, 0o755);
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { env: { ...process.env, ORCA_ADE_BIN: fake } });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("original Orca Task/Dispatch differs");
  expect(JSON.parse(readFileSync(pending, "utf8")).phase).toBe("dispatching");
  expect(existsSync(duplicate)).toBe(false);
});

test("a temporary Orca lookup failure is retried, keeps the original Task and dispatches nothing twice", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-orca-outage-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const init = Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "one-line request"]);
  expect(init.exitCode, init.stderr.toString()).toBe(0);
  const spec = join(dir, "spec.md"); writeFileSync(spec, "accepted spec\n");
  const handoff = join(dir, "spec-handoff.json");
  writeFileSync(handoff, JSON.stringify({ stage: "spec", outcome: "done", artifacts: { spec }, summary: "done" }));
  const receipt = join(dir, "original-receipt.json");
  writeFileSync(receipt, JSON.stringify({ run: "run_test", from: "term_coordinator", worktree: `path:${dir}`,
    task: "task_original", dispatch: "ctx_original", terminal: "term_worker", state: "turn_started", turn_started: true }));
  const pending = join(dir, "runner-pending.json");
  writeFileSync(pending, JSON.stringify({ stage: "spec", handoff, dispatch_receipt: receipt, task: "task_original",
    terminal: "term_worker", sent_at: new Date().toISOString(), phase: "dispatched" }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1 }));
  const calls = join(dir, "task-list-calls"), duplicate = join(dir, "duplicate-task");
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then
  if [ ! -e '${calls}' ]; then touch '${calls}'; echo 'runtime temporarily unavailable' >&2; exit 42; fi
  echo '{"ok":true,"result":{"tasks":[{"id":"task_original","status":"completed","result":"{\\"outcome\\":\\"succeeded\\",\\"reportedBy\\":\\"term_worker\\"}"}]}}'; exit 0
fi
if [ "$1 $2" = "terminal close" ]; then echo '{"ok":true,"result":{"closed":1}}'; exit 0; fi
if [ "$1 $2" = "terminal create" ]; then echo 'stop after recovered Spec' >&2; exit 43; fi
if [ "$1 $2" = "orchestration task-create" ]; then touch '${duplicate}'; exit 44; fi
exit 99
`);
  chmodSync(fake, 0o755);
  const env = { ...process.env, ORCA_ADE_BIN: fake };
  // The failed lookup is asked again; the original Task is accepted, nothing is dispatched twice.
  const second = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env });
  expect(second.exitCode).toBe(1); // Deliberately stop when the next review terminal would start.
  expect(second.stderr.toString()).not.toContain("runtime temporarily unavailable");
  expect(second.stdout.toString()).toContain('"event":"accepted","stage":"spec"');
  expect(JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8")).stage).toBe("spec_review");
  expect(existsSync(duplicate)).toBe(false);
});

test("failed worker without a handoff stops the runner and preserves its Task for inspection", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-failed-worker-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "request"]).exitCode).toBe(0);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1 }));
  const pending = join(dir, "runner-pending.json");
  writeFileSync(pending, JSON.stringify({ stage: "spec", handoff: join(dir, "missing-handoff.json"),
    dispatch_receipt: join(dir, "receipt.json"), task: "task_failed", terminal: "term_worker", phase: "dispatched", sent_at: new Date().toISOString() }));
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_failed","status":"failed","result":"worker exited"}]}}'; exit 0; fi
exit 99
`);
  chmodSync(fake, 0o755);
  const result = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake } });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("task_failed ended failed");
  expect(JSON.parse(readFileSync(pending, "utf8")).task).toBe("task_failed");
  expect(JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8")).stage).toBe("spec");
});

test("a recovered legacy unit Task with failed worker evidence cannot manufacture a pass", () => {
  const f = legacyUnitFixture();
  writeFileSync(join(f.repo, "fail.test.js"), "require('node:test')('regression',()=>{throw new Error('actual failure')});\n");
  const actual = Bun.spawnSync(["node", "--test", "fail.test.js"], { cwd: f.repo });
  expect(actual.exitCode).toBe(1);
  expect(actual.stdout.toString()).toContain("# fail 1");
  const evidence = workerVerificationFixture(f.dir, f.repo, actual.stdout.toString()+actual.stderr.toString(), { command: "node --test fail.test.js", exit_code: actual.exitCode, failed_tests: 1 });
  f.handIn({ unit_results: evidence }, "fail");
  const receipt = JSON.parse(readFileSync(f.receipt, "utf8")); receipt.from = "term_coordinator"; receipt.from = "term_coordinator"; receipt.turn_started = false; receipt.dispatch = "ctx_unit"; receipt.state = "send_outcome_unknown"; receipt.request_id = "original-request"; receipt.preamble = "original prompt";
  writeFileSync(f.receipt, JSON.stringify(receipt));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ ...f.pending, phase: "dispatching", task: undefined, terminal: undefined }));
  const result = f.resume();
  expect(result.stdout.toString(), result.stderr.toString()).toContain('"event":"dispatch_recovered","stage":"unit_verify","task":"task_unit"');
  expect(result.stdout.toString()).not.toContain('"outcome":"pass"');
  expect(JSON.parse(readFileSync(f.statePath, "utf8")).stage).toBe("unit_verify");
  expect(existsSync(f.marker)).toBe(false);
  expect(existsSync(join(f.dir, "verification", "unit-runner.json"))).toBe(false);
  expect(readFileSync(f.calls, "utf8")).not.toContain("orchestration task-create");
});

test("Node worker output is accepted from raw evidence without the runner executing the command", () => {
  const f = legacyUnitFixture();
  mkdirSync(join(f.repo, "tests"));
  writeFileSync(join(f.repo, "tests", "pass.test.js"), "const {test}=require('node:test'); test('worker regression',()=>{});\n");
  writeFileSync(join(f.repo, "tests", "second.test.js"), "require('node:test')('second worker regression',()=>{});\n");
  const actual = Bun.spawnSync(["node", "--test", "tests/pass.test.js", "tests/second.test.js"], { cwd: f.repo });
  expect(actual.exitCode, actual.stderr.toString()).toBe(0);
  expect(actual.stdout.toString()).toContain("# tests 2");
  const evidence = workerVerificationFixture(f.dir, f.repo, actual.stdout.toString()+actual.stderr.toString(), { command: "node --test tests/pass.test.js tests/second.test.js", tests_run: 2 });
  f.handIn({ unit_results: evidence });
  const result = f.resume();
  expect(result.stdout.toString(), result.stderr.toString()).toContain('"event":"accepted","stage":"unit_verify","outcome":"pass","next":"e2e_verify"');
  const state = JSON.parse(readFileSync(f.statePath, "utf8"));
  expect(state.stage).toBe("e2e_verify");
  expect(state.history.some((item: any) => item.from === "unit_verify" && item.outcome === "pass")).toBe(false);
  expect(state.artifacts.unit_results.sha256).toBe(createHash("sha256").update(readFileSync(evidence)).digest("hex"));
  expect(JSON.parse(readFileSync(join(f.dir, "verified-trees.json"), "utf8")).unit_evidence).toBe(evidence);
  expect(existsSync(f.marker)).toBe(false);
  expect(existsSync(join(f.dir, "verification", "unit-runner.json"))).toBe(false);
});

test("an old unit stage without evidence waits and the public back parameter sends validation to R&D", () => {
  const f = legacyUnitFixture();
  const before = readFileSync(f.statePath, "utf8");
  const result = f.resume();
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString()).toContain('"event":"legacy_unit_requires_worker_evidence"');
  expect(readFileSync(f.statePath, "utf8")).toBe(before);
  expect(existsSync(f.marker)).toBe(false);
  expect(existsSync(f.calls)).toBe(false);
  const back = f.resume("--back-to", "unit_verify", "--reason", "R&D must provide actual verification");
  expect(back.stdout.toString(), back.stderr.toString()).toContain('"event":"sent_back","to":"unit_verify"');
  expect(JSON.parse(readFileSync(f.statePath, "utf8")).stage).toBe("implement");
  expect(existsSync(f.marker)).toBe(false);
  expect(existsSync(join(f.dir, "verification", "unit-runner.json"))).toBe(false);
});

test("a legacy unit worker still in flight keeps its original Task and dispatch until actual evidence arrives", async () => {
  const f = legacyUnitFixture();
  f.handIn({}); rmSync(f.handoff);
  const fake = join(f.dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh\necho "$*" >> '${f.calls}'\nif [ "$1 $2" = "orchestration task-list" ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_unit","status":"dispatched"}]}}'; exit 0; fi\nexit 99\n`);
  const before = readFileSync(join(f.dir, "runner-pending.json"), "utf8");
  const running = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", f.dir],
    { env: { ...process.env, ORCA_ADE_BIN: fake }, stdout: "pipe", stderr: "pipe" });
  try {
    const deadline = Date.now() + 60_000;
    while ((!existsSync(f.calls) || !readFileSync(f.calls, "utf8").includes("orchestration task-list")) && Date.now() < deadline) await Bun.sleep(20);
    expect(existsSync(f.calls)).toBe(true);
    expect(readFileSync(f.calls, "utf8")).toContain("orchestration task-list");
    expect(running.exitCode).toBeNull();
    expect(readFileSync(join(f.dir, "runner-pending.json"), "utf8")).toBe(before);
    expect(JSON.parse(readFileSync(f.statePath, "utf8")).stage).toBe("unit_verify");

    expect(readFileSync(f.calls, "utf8")).not.toContain("orchestration task-create");
    expect(readFileSync(f.calls, "utf8")).not.toContain("terminal close");
    expect(existsSync(f.marker)).toBe(false);
  } finally {
    running.kill(); await running.exited;
    if (existsSync(join(f.dir, "runner.lock"))) unlockStaleRun(f.dir, running.pid);
  }
  expect(await new Response(running.stdout).text()).not.toContain('"event":"accepted"');
});

test("a PM's document hand-in set aside keeps its terminal for revisions", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-set-aside-author-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "request"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), stage: "docs_update" }));
  const handoff = join(dir, "docs-handoff.json"); writeFileSync(handoff, JSON.stringify({ stage: "docs_update", outcome: "done", artifacts: {} }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "docs_update", handoff, dispatch_receipt: join(dir, "receipt.json"),
    task: "task_docs", terminal: "term_docs", phase: "dispatched", sent_at: new Date().toISOString(), agent: "claude" }));
  // An earlier docs author, replaced by this one: let go.
  writeFileSync(join(dir, "authors.json"), JSON.stringify({ PM: { terminal: "term_old_docs", task: "task_old_docs" },
    Maintainer: { terminal: "term_docs", task: "task_prior_docs" } }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: dir, poll_seconds: 1 }));
  const fake = join(dir, "fake-orca"), closed = join(dir, "closed");
  writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_docs","status":"completed"}]}}' ;;
  'terminal close') echo "$4" >> '${closed}'; echo '{"ok":true,"result":{}}' ;;
  *) exit 99 ;;
esac
`);
  chmodSync(fake, 0o755);
  const back = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir, "--back-to", "unit_verify", "--reason", "redo the checks"], { env: { ...process.env, ORCA_ADE_BIN: fake } });
  expect(back.stdout.toString(), back.stderr.toString()).toContain('"event":"sent_back","to":"unit_verify"');
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("implement");
  expect(JSON.parse(readFileSync(join(dir, "authors.json"), "utf8")).PM).toEqual({ terminal: "term_docs", task: "task_docs", agent: "claude", dispatch_receipt: join(dir,"receipt.json") });
  expect(JSON.parse(readFileSync(join(dir, "authors.json"), "utf8")).Maintainer).toBeUndefined();
  expect(existsSync(closed)).toBe(false);
  expect(JSON.parse(readFileSync(join(dir,"author-transfers","PM-task_old_docs.json"),"utf8")).cleanup).toBe("needs_identity_check");
});

test("a blocked Run keeps its workers for when it goes on; an ended Run lets them go", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-blocked-authors-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "request"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: dir, poll_seconds: 1 }));
  writeFileSync(join(dir, "authors.json"), JSON.stringify({ spec: { terminal: "term_spec", task: "task_spec" }, implement: { terminal: "term_dev", task: "task_dev" }, e2e_verify: { terminal: "term_test", task: "task_test" }, docs_update: { terminal: "term_docs", task: "task_docs" } }));
  const fake = join(dir, "fake-orca"), closed = join(dir, "closed");
  writeFileSync(fake, `#!/bin/sh\nif [ "$1 $2" = "terminal close" ]; then echo "$4" >> '${closed}'; echo '{"ok":true,"result":{}}'; exit 0; fi\nexit 99\n`);
  chmodSync(fake, 0o755);
  const at = (stage: string) => { writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), stage }));
    return Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake, HOME: dir } }); };
  expect(at("blocked").stdout.toString()).toContain('"event":"paused","stage":"blocked"');
  expect(Object.keys(JSON.parse(readFileSync(join(dir, "authors.json"), "utf8")))).toEqual(["PM", "RD", "QA", "Maintainer"]);
  expect(existsSync(closed)).toBe(false);
  // The coordinator cancels the blocked Run (workflowctl, not the runner): the kept workers are let go too.
  const cancelled = Bun.spawnSync([process.execPath, ctl, "cancel", "--run-dir", dir, "--reason", "不做了", "--actor", "owner"], { env: { ...process.env, ORCA_ADE_BIN: fake, HOME: dir } });
  expect(cancelled.exitCode, cancelled.stderr.toString()).toBe(0);
  expect(JSON.parse(readFileSync(join(dir, "authors.json"), "utf8"))).toEqual({});
  expect(existsSync(closed)).toBe(false);
  const transfers = readdirSync(join(dir,"author-transfers"));
  expect(transfers).toHaveLength(4);
  expect(transfers.map(name=>JSON.parse(readFileSync(join(dir,"author-transfers",name),"utf8")).cleanup)).toEqual(Array(4).fill("needs_identity_check"));
});

test("a reported real-environment test failure enters the test-fix loop", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-e2e-failure-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "request"]).exitCode).toBe(0);
  const spec = join(dir, "spec.md"), plan = join(dir, "plan.md");
  writeFileSync(spec, "acceptance case\n"); writeFileSync(plan, "real-environment check\n");
  const statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8")); state.stage = "e2e_verify"; state.repo_path = dir; fixtureOrigin(dir);
  const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  state.artifacts.spec = { path: spec, sha256: digest(spec) }; state.artifacts.plan = { path: plan, sha256: digest(plan) };
  writeFileSync(statePath, JSON.stringify(state));
  const evidence = join(dir, "e2e.md"); writeFileSync(evidence, "Actual service returned 500; command exit 1.\n");
  const handoff = join(dir, "e2e-handoff.json");
  writeFileSync(handoff, JSON.stringify({ stage: "e2e_verify", outcome: "fail", artifacts: { e2e_results: evidence }, summary: "service returned 500" }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "e2e_verify", handoff,
    dispatch_receipt: join(dir, "receipt.json"), task: "task_failed_e2e", terminal: "term_worker", phase: "dispatched", sent_at: new Date().toISOString() }));
  writeFileSync(join(dir, "authors.json"), JSON.stringify({ RD: { terminal: "term_rd", task: "task_develop", agent: "codex", dispatch_receipt: protectedReceipt(dir,"rd-receipt.json","term_rd","task_develop","codex") },
    QA: { terminal: "term_worker", task: "task_failed_e2e", agent: "codex" } }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1, worker_agent: "codex" }));
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_failed_e2e","status":"failed","result":"{\\"outcome\\":\\"failed\\",\\"reportedBy\\":\\"term_worker\\"}"}]}}'; exit 0; fi
if [ "$1 $2" = "terminal show" ]; then echo '{"ok":true,"result":{"terminal":{"handle":"term_rd","connected":true,"writable":true,"agentIdentity":"codex","worktreePath":"${dir}","ptyId":"pty","incarnationId":"launch1"}}}'; exit 0; fi
if [ "$1 $2" = "terminal close" ]; then echo '{"ok":true,"result":{"closed":1}}'; exit 0; fi
if [ "$1 $2" = "terminal create" ]; then exit 43; fi
exit 99
`);
  chmodSync(fake, 0o755);
  const result = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake } });
  expect(result.exitCode).toBe(1); // The fake Orca stops the subsequent test-fix dispatch.
  expect(result.stdout.toString(), result.stderr.toString()).toContain('"event":"accepted","stage":"e2e_verify","outcome":"fail","next":"test_fix"');
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("test_fix");
  // An old in-flight QA task must not replace the retained RD session on upgrade.
  const authors = JSON.parse(readFileSync(join(dir, "authors.json"), "utf8"));
  expect(authors.RD.terminal).toBe("term_rd");
  expect(authors.QA).toBeUndefined();
});

test("an old in-flight TR hand-in is settled once, preserved, and routed to documents", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-retired-tr-"));
  const repo = mkdtempSync(join(tmpdir(), "workflow-runner-retired-tr-repo-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "legacy request"]).exitCode).toBe(0);
  fixtureOrigin(repo);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "test_acceptance"; state.repo_path = repo; writeFileSync(statePath, JSON.stringify(state));
  const report = join(dir, "old-tr.json"), handoff = join(dir, "old-tr-handoff.json");
  const currentTree = deliveryVersion(dir, repo);
  writeFileSync(report, JSON.stringify({ outcome: "pass", reviewed_tree: currentTree, gaps: [] }));
  mkdirSync(join(repo, "docs", "assets"), { recursive: true });
  writeFileSync(join(repo, "docs", "assets", "diagram.py"), "document generator changed after TR\n");
  writeFileSync(handoff, JSON.stringify({ stage: "test_acceptance", outcome: "pass", artifacts: { test_acceptance: report } }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "test_acceptance", handoff,
    dispatch_receipt: join(dir, "receipt.json"), task: "task_old_tr", terminal: "term_old_tr", phase: "dispatched", sent_at: new Date().toISOString() }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1 }));
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_old_tr","status":"completed","result":"{\\"outcome\\":\\"succeeded\\",\\"reportedBy\\":\\"term_old_tr\\"}"}]}}'; exit 0; fi
if [ "$1 $2" = "terminal close" ]; then echo '{"ok":true,"result":{"closed":1}}'; exit 0; fi
if [ "$1 $2" = "terminal create" ]; then exit 43; fi
exit 99
`);
  chmodSync(fake, 0o755);
  Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake } });
  const after = JSON.parse(readFileSync(statePath, "utf8"));
  expect(after.stage).toBe("docs_update");
  expect(after.artifacts.test_acceptance).toMatchObject({ path: report, sha256: createHash("sha256").update(readFileSync(report)).digest("hex") });
  expect(after.history.filter((entry: any) => entry.outcome === "retired_pass")).toHaveLength(1);
  expect(existsSync(join(dir, "runner-pending.json"))).toBe(false);
  expect(readdirSync(join(dir, "handoffs")).filter(name => name === "accepted-retired-task_old_tr.json")).toHaveLength(1);
});

test("a retired TR pass without its report is rejected and its missing QA evidence is not accepted", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-retired-tr-missing-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "legacy request"]).exitCode).toBe(0);
  fixtureOrigin(dir);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "test_acceptance"; state.repo_path = dir; writeFileSync(statePath, JSON.stringify(state));
  const handoff = join(dir, "old-tr-handoff.json");
  writeFileSync(handoff, JSON.stringify({ stage: "test_acceptance", outcome: "pass", artifacts: {} }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "test_acceptance", handoff,
    dispatch_receipt: join(dir, "receipt.json"), task: "task_old_tr", terminal: "term_old_tr", phase: "dispatched", sent_at: new Date().toISOString() }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1 }));
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_old_tr","status":"completed","result":"{\\"outcome\\":\\"succeeded\\",\\"reportedBy\\":\\"term_old_tr\\"}"}]}}'; exit 0; fi
if [ "$1 $2" = "terminal close" ]; then echo '{"ok":true,"result":{"closed":1}}'; exit 0; fi
if [ "$1 $2" = "terminal create" ]; then exit 43; fi
exit 99
`);
  chmodSync(fake, 0o755);
  Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake } });
  const after = JSON.parse(readFileSync(statePath, "utf8"));
  expect(after.stage).toBe("e2e_verify");
  expect(after.artifacts.test_acceptance).toBeUndefined();
  expect(after.history.some((entry: any) => entry.outcome === "retired_pass")).toBe(false);
  expect(existsSync(join(dir, "handoffs", "accepted-retired-task_old_tr.json"))).toBe(false);
});

test("cross-model-review findings drive the fix loop, and one review suffices when the other provider is unavailable", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-review-finding-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", repo, ...args]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  git("init", "-q"); git("config", "user.name", "Workflow Test"); git("config", "user.email", "workflow@example.test");
  writeFileSync(join(repo, "app.txt"), "original\n"); git("add", "app.txt"); git("commit", "-qm", "base");
  writeFileSync(join(repo, "app.txt"), "unsafe change\n");
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "review this change"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8")); state.stage = "code_review";
  const plan = join(dir, "plan.md"); writeFileSync(plan, "Fix and retest high-severity findings.\n");
  state.artifacts.plan = { path: plan, sha256: createHash("sha256").update(readFileSync(plan)).digest("hex") };
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
  const fakeOrca = join(dir, "fake-orca");
  // The worker followed cross-model-review: Codex had no quota, Claude reviewed.
  const review = (name: string, report: object, task: string, markdownFirst = false, env: Record<string, string> = {}) => {
    const evidence = join(dir, `${name}-claude.md`); writeFileSync(evidence, "claude review transcript\n");
    const path = join(dir, `${name}.json`);
    writeFileSync(path, JSON.stringify({ ...report, reviews: (report as any).reviews ?? [
      { source: "codex", status: "unavailable", reason: "codex exec review: usage limit reached" },
      { source: "claude", status: "completed", evidence },
      // A reviewer's own merged summary next to the two reviews: not a provider, left aside.
      { source: "merged-report", status: "completed", evidence },
    ] }));
    const handoff = join(dir, `${name}-handoff.json`);
    const markdown = join(dir, `${name}.md`); writeFileSync(markdown, "# Review\n");
    // markdownFirst: the reviewer handed in its Markdown report as code_review and the verdict under another key.
    const artifacts = markdownFirst ? { code_review: markdown, code_review_json: path, unit_results: workerVerificationFixture(dir, repo) } : { code_review: path, unit_results: workerVerificationFixture(dir, repo) };
    writeFileSync(handoff, JSON.stringify({ stage: "code_review", outcome: "pass", artifacts, summary: "reviewed",
      ...((report as any).close_nonblocking ? { review_followup: { review_sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
        base_tree: (report as any).review_tree, scope_unchanged: true, fixes: [{ finding: 0, files: ["app.txt"] }], validation: "affected self-check completed" } } : {}) }));
    writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "code_review", handoff,
      dispatch_receipt: join(dir, `${name}-receipt.json`), task, terminal: "term_reviewer", phase: "dispatched",
      review_git_fingerprint: dirtyFingerprints(repo), review_head: git("rev-parse", "HEAD"), sent_at: new Date().toISOString() }));
    writeFileSync(fakeOrca, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then echo '{"ok":true,"result":{"tasks":[{"id":"${task}","status":"completed","result":"{\\"outcome\\":\\"succeeded\\",\\"reportedBy\\":\\"term_reviewer\\"}"}]}}'; exit 0; fi
if [ "$1 $2" = "terminal close" ]; then echo '{"ok":true,"result":{"closed":1}}'; exit 0; fi
exit 99
`);
    chmodSync(fakeOrca, 0o755);
    return Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca, ...env } });
  };

  // A missing provider must be named with its reason; silence is not accepted.
  const unexplained = review("review-0", { blocking_count: 0, findings: [], reviews: [{ source: "claude", status: "completed", evidence: plan }, { source: "codex", status: "unavailable" }] }, "task_review_0");
  // A malformed verdict goes back to the reviewer with the reason instead of stopping the Run.
  expect(unexplained.stdout.toString()).toContain('"event":"handoff_sent_back","stage":"code_review"');
  expect(unexplained.stdout.toString()).toContain("the codex review must be completed with its raw output file, or unavailable with the reason");
  // One file given as both reviews is not two reviews: back to the reviewer now, not stopped at the gate.
  const shared = review("review-0b", { blocking_count: 0, findings: [], reviews: [{ source: "codex", status: "completed", evidence: plan }, { source: "claude", status: "completed", evidence: plan }] }, "task_review_0b");
  expect(shared.stdout.toString(), shared.stderr.toString()).toContain("the codex and claude reviews must each have their own raw output file");

  // The stated count is wrong and the severity capitalised: the runner counts the findings itself.
  const first = review("review-1", { blocking_count: 0, findings: [{ severity: "High", file: "app.txt", line: 1, summary: "unsafe change", sources: ["claude"] }] }, "task_review_1");
  expect(first.stdout.toString(), first.stderr.toString()).toContain('"event":"accepted","stage":"code_review","outcome":"high_severity","next":"review_fix"');
  const updated = JSON.parse(readFileSync(statePath, "utf8"));
  expect(updated.stage).toBe("review_fix");
  const combined = JSON.parse(readFileSync(updated.artifacts.code_review.path, "utf8"));
  expect(combined).toMatchObject({ blocking_count: 1, unavailable: [{ source: "codex", reason: "codex exec review: usage limit reached" }] });
  expect(combined.reviews.map((entry: any) => entry.source)).toEqual(["claude"]);

  // After fixing the finding and rerunning unit tests, a new full-diff review is required; one completed review passes the gate.
  writeFileSync(join(repo, "app.txt"), "safe change\n");
  const transition = (...args: string[]) => Bun.spawnSync([process.execPath, ctl, ...args, "--run-dir", dir]);
  const unitResults = workerVerificationFixture(dir, repo);
  expect(transition("record", "--artifact", "unit_results", "--file", unitResults).exitCode).toBe(0);
  expect(transition("transition", "--outcome", "done").exitCode).toBe(0);
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("code_review");
  const tested = Bun.spawnSync(["bash", "-c", `cd '${repo}' && git add -A && git write-tree && git reset -q`]).stdout.toString().trim();
  writeFileSync(join(dir, "verified-trees.json"), JSON.stringify({ unit_tree: tested }));
  // Only critical and high findings in code block: a medium one goes to the author's judgment, a high one about the
  // documents goes to the docs stage, and the reviewer's own count (which took the medium one in) does not stand.
  const second = review("review-2", { blocking_count: 2, findings: [
    { severity: "medium", file: "app.txt", line: 1, summary: "could be clearer" },
    { severity: "high", kind: "documentation", file: "docs/design.md", line: 3, summary: "still names the old tool" },
    { severity: "high", kind: "documentation", file: "tools/generate-reference.ts", line: 1, summary: "diagram layout" }] }, "task_review_2", true);
  expect(second.stdout.toString(), second.stderr.toString()).toContain('"event":"accepted","stage":"code_review","outcome":"pass","next":"docs_update"');
  const clean = JSON.parse(readFileSync(JSON.parse(readFileSync(statePath, "utf8")).artifacts.code_review.path, "utf8"));
  expect(clean.blocking_count).toBe(0);
  expect(JSON.parse(readFileSync(join(dir, "reviews", "doc-findings.json"), "utf8"))).toEqual([]);
  expect(clean.findings).toEqual([expect.objectContaining({ severity: "medium", file: "app.txt" })]);
  expect(JSON.parse(readFileSync(join(dir, "reviews", "open-findings.json"), "utf8"))).toEqual([expect.objectContaining({ severity: "medium", file: "app.txt" })]);
  expect(clean.diff_sha256).not.toBe(combined.diff_sha256);

  // Back at the code review with nothing changed since that pass: its report stands, no reviewer is sent.
  const snapshot = Bun.spawnSync(["bash", "-c", `cd '${repo}' && git add -A && git write-tree && git reset -q`]).stdout.toString().trim();
  writeFileSync(join(dir, "verified-trees.json"), JSON.stringify({ unit_tree: snapshot }));
  const back = JSON.parse(readFileSync(statePath, "utf8")); back.stage = "code_review"; writeFileSync(statePath, JSON.stringify(back));
  const reused = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca } });
  expect(reused.stdout.toString(), reused.stderr.toString()).toContain('"event":"code_review_carried"');
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("docs_update");
  expect(JSON.parse(readFileSync(join(dir, "verified-trees.json"), "utf8")).review_tree).toBeUndefined();
  // The latest review decides: one that found problems is not outvoted by an earlier pass.
  const latest = readdirSync(join(dir, "reviews")).filter(name => name.startsWith("code-double-")).sort().at(-1)!;
  const during = JSON.parse(readFileSync(join(dir, "reviews", latest), "utf8"));
  writeFileSync(join(dir, "reviews", `code-double-${Date.now() + 5000}.json`), JSON.stringify({ ...during, blocking_count: 1 }));
  const midReview = JSON.parse(readFileSync(statePath, "utf8")); midReview.stage = "code_review"; writeFileSync(statePath, JSON.stringify(midReview));
  writeFileSync(join(dir, "verified-trees.json"), JSON.stringify({ unit_tree: snapshot }));
  const notCarried = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca } });
  expect(notCarried.stdout.toString()).not.toContain('"event":"code_review_carried"');
  rmSync(join(dir, "runner-pending.json"), { force: true });
  for (const name of readdirSync(join(dir, "reviews"))) if (name.startsWith("code-double-") && name > latest) rmSync(join(dir, "reviews", name));
  // A review from before a requirement change judged the code against the old Spec: not carried.
  const withChange = JSON.parse(readFileSync(statePath, "utf8"));
  withChange.stage = "code_review"; withChange.history.push({ at: new Date(Date.now() + 1000).toISOString(), from: "change_approval", outcome: "change_develop", to: "implement" });
  writeFileSync(statePath, JSON.stringify(withChange));
  const afterChange = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca } });
  expect(afterChange.stdout.toString()).not.toContain('"event":"code_review_carried"');
  rmSync(join(dir, "runner-pending.json"), { force: true });
  withChange.history.pop(); writeFileSync(statePath, JSON.stringify(withChange));
  // Changed code since: reviewed again.
  writeFileSync(join(repo, "app.txt"), "safe change, edited\n");
  const changedBack = JSON.parse(readFileSync(statePath, "utf8")); changedBack.stage = "code_review"; writeFileSync(statePath, JSON.stringify(changedBack));
  const notReused = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca } });
  expect(notReused.stdout.toString()).not.toContain('"event":"code_review_reused"');
  rmSync(join(dir, "runner-pending.json"), { force: true });
  writeFileSync(join(repo, "app.txt"), "safe change\n");
  const restored = JSON.parse(readFileSync(statePath, "utf8")); restored.stage = "e2e_verify"; writeFileSync(statePath, JSON.stringify(restored));

  // A new CR delivery supplies its own affected validation. The configured compatibility command is never run.
  git("add", "."); git("commit", "-qm", "tested");
  const marker = join(dir, "cr-runner-tests-executed");
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "runner.json"), "utf8")), unit_command: `touch '${marker}'` }));
  writeFileSync(join(repo, "app.txt"), "safe change repaired in CR\n");
  const current = JSON.parse(readFileSync(statePath, "utf8")); current.stage = "code_review"; writeFileSync(statePath, JSON.stringify(current));
  const passing = review("review-3", { blocking_count: 0, findings: [] }, "task_review_3");
  expect(passing.stdout.toString(), passing.stderr.toString()).toContain('"outcome":"pass","next":"docs_update"');
  expect(passing.stdout.toString()).not.toContain("unit_tests_after_review");
  const verified = JSON.parse(readFileSync(join(dir, "verified-trees.json"), "utf8"));
  expect(verified.unit_tree).toBe(verified.review_tree);
  expect(existsSync(marker)).toBe(false);

  // A round with an impact surface: a medium finding outside it waits for the author's judgment, but a high one blocks
  // wherever it is (outside the surface it means the surface missed something).
  writeFileSync(join(repo, "other.txt"), "reviewed before\n"); git("add", "other.txt"); git("commit", "-qm", "other");
  const surfaceTree = Bun.spawnSync(["bash", "-c", `cd '${repo}' && git add -A && git write-tree && git reset -q`]).stdout.toString().trim();
  writeFileSync(join(dir, "scope.json"), JSON.stringify({ reason: "bug_fix", key: "k", acs: ["AC-1"], modules: [], docs: false, why: "w", paths: ["app.txt"], files: ["app.txt"],
    base: git("rev-parse", "HEAD^{tree}"), previous: {}, at: "t" }));
  const atReview = (name: string, findings: object[]) => {
    writeFileSync(join(dir, "verified-trees.json"), JSON.stringify({ unit_tree: surfaceTree }));
    const current = JSON.parse(readFileSync(statePath, "utf8")); current.stage = "code_review"; writeFileSync(statePath, JSON.stringify(current));
    return review(name, { blocking_count: 0, findings }, `task_${name}`).stdout.toString();
  };
  expect(atReview("review-5", [{ severity: "medium", file: "other.txt", line: 1, summary: "an old issue elsewhere" }])).toContain('"outcome":"pass"');
  expect(JSON.parse(readFileSync(join(dir, "reviews", "open-findings.json"), "utf8"))).toEqual(expect.arrayContaining([expect.objectContaining({ file: "other.txt" })]));
  expect(atReview("review-6", [{ severity: "high", file: "other.txt", line: 1, summary: "broken by this round's change" }])).toContain('"outcome":"high_severity"');
  // The review covered the whole change; no inferred impact surface changes the scope.
  expect(JSON.parse(readFileSync(join(dir, "scope.json"), "utf8")).files).not.toContain("other.txt");
}, 300_000); // many independent runner invocations; each original assertion remains


test("a CR Task checks review provenance and lets the author decide test applicability", () => {
  for (const kind of ["final", "old review", "missing tests", "mixed provider", "blocking", "nonblocking repair"]) {
    const f = legacyUnitFixture();
    const state = JSON.parse(readFileSync(f.statePath, "utf8")); state.stage = "code_review";
    writeFileSync(f.statePath, JSON.stringify(state));
    const initial = JSON.parse(readFileSync(workerVerificationFixture(f.dir, f.repo), "utf8")).tree_sha256;
    writeFileSync(join(f.repo, "app.ts"), "export const repaired = true;\n");
    const tests = workerVerificationFixture(f.dir, f.repo);
    const final = JSON.parse(readFileSync(tests, "utf8")).tree_sha256;
    const raw = join(f.dir, "claude-review.txt"); writeFileSync(raw, "fixture independent final review\n");
    const review = join(f.dir, "review.json");
    const readTree = ["old review", "nonblocking repair"].includes(kind) ? initial : final;
    writeFileSync(review, JSON.stringify({ review_tree: readTree, blocking_count: kind === "blocking" ? 1 : 0,
      findings: kind === "blocking" ? [{ severity: "high", file: "app.ts", line: 1, summary: "unfixed problem" }] : kind === "nonblocking repair" ? [{ severity: "medium", file: "app.ts", line: 1, summary: "contained repair" }] : [],
      reviews: [{ source: "claude", status: "completed", evidence: raw, review_tree: kind === "mixed provider" ? initial : readTree },
        { source: "codex", status: "unavailable", reason: "fixture provider not invoked" }] }));
    writeFileSync(f.handoff, JSON.stringify({ stage: "code_review", outcome: "pass", artifacts: { code_review: review, ...(kind === "missing tests" ? {} : { unit_results: tests }) },
      ...(kind === "nonblocking repair" ? { review_followup: { review_sha256: createHash("sha256").update(readFileSync(review)).digest("hex"),
        base_tree: initial, scope_unchanged: true, fixes: [{ finding: 0, files: ["app.ts"] }], validation: "affected checks passed" } } : {}) }));
    writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ ...f.pending, stage: "code_review", started_tree: initial, cr_self_fix: true }));
    const result = f.resume(), output = result.stdout.toString()+result.stderr.toString();
    const after = JSON.parse(readFileSync(f.statePath, "utf8"));
    if (kind === "final" || kind === "nonblocking repair" || kind === "missing tests") {
      expect(output, kind).toContain('"event":"accepted","stage":"code_review","outcome":"pass","next":"docs_update"');
      expect(after.stage).toBe("docs_update");
      const verified = JSON.parse(readFileSync(join(f.dir, "verified-trees.json"), "utf8"));
      if (kind !== "missing tests") expect(verified.unit_tree).toBe(final);
      expect(verified.review_tree).toBe(final);
      expect(after.history.some((item: any) => item.to === "review_fix")).toBe(false);
      if (kind === "nonblocking repair") {
        const captured = JSON.parse(readFileSync(after.artifacts.code_review.path, "utf8"));
        expect(captured.review_tree).toBe(initial);
        expect(captured.coverage_tree).toBe(final);
        expect(captured.nonblocking_followup.independent_review).toBe(false);
        const reporting = JSON.parse(readFileSync(f.statePath, "utf8")); reporting.stage = "report";
        writeFileSync(f.statePath, JSON.stringify(reporting));
        const dispatch = f.resume();
        const facts = join(f.dir, "delivery", "report-facts.md");
        expect(existsSync(facts), dispatch.stderr.toString()).toBe(true);
        expect(readFileSync(facts, "utf8")).toContain("app.ts");
        expect(readFileSync(facts, "utf8")).toContain("nonblocking_fixes_closed");

      }
    } else {
      expect(output, kind).toContain('"event":"handoff_sent_back","stage":"code_review"');
      expect(after.stage, kind).toBe("code_review");
      expect(output, kind).not.toContain('"next":"review_fix"');
      expect(after.history.some((item: any) => item.from === "code_review" && item.outcome === "pass"), kind).toBe(false);
    }
    expect(existsSync(f.marker), kind).toBe(false);
    expect(output, kind).not.toContain("unit_tests_after_review");
  }
}, 300_000);

test("a new QA Task repairs and retests before one final handoff instead of handing routine failures to test_fix", () => {
  const f = legacyUnitFixture(), state = JSON.parse(readFileSync(f.statePath, "utf8"));
  state.stage = "e2e_verify"; writeFileSync(f.statePath, JSON.stringify(state));
  const evidence = join(f.dir, "e2e-results.md"); writeFileSync(evidence, "Actual service returned 500; repair and retest not finished.\n");
  writeFileSync(f.handoff, JSON.stringify({ stage: "e2e_verify", outcome: "fail", artifacts: { e2e_results: evidence } }));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ ...f.pending, stage: "e2e_verify", qa_self_fix: true }));
  const result = f.resume(), output = result.stdout.toString() + result.stderr.toString();
  expect(output).toContain("finish the QA test/fix/retest loop");
  expect(output).toContain('"event":"handoff_sent_back","stage":"e2e_verify"');
  const after = JSON.parse(readFileSync(f.statePath, "utf8"));
  expect(after.stage).toBe("e2e_verify");
  expect(after.history.some((entry: any) => entry.to === "test_fix")).toBe(false);
  expect(existsSync(f.marker)).toBe(false);
}, 120_000);

test("a new QA Task hands in its repaired final version with tests once, then proceeds to CR", () => {
  const f = legacyUnitFixture(), state = JSON.parse(readFileSync(f.statePath, "utf8"));
  state.stage = "e2e_verify"; writeFileSync(f.statePath, JSON.stringify(state));
  const initial = JSON.parse(readFileSync(workerVerificationFixture(f.dir, f.repo), "utf8")).tree_sha256;
  writeFileSync(join(f.dir, "verified-trees.json"), JSON.stringify({ unit_tree: initial }));
  writeFileSync(join(f.repo, "app.ts"), "export const repaired = true;\n");
  const tests = workerVerificationFixture(f.dir, f.repo), evidence = join(f.dir, "e2e-results.md");
  writeFileSync(evidence, "Initial real check failed, fixed the defect, affected real check passed on final code.\n");
  writeFileSync(f.handoff, JSON.stringify({ stage: "e2e_verify", outcome: "pass", artifacts: { e2e_results: evidence, unit_results: tests } }));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ ...f.pending, stage: "e2e_verify", qa_self_fix: true }));
  const result = f.resume(), output = result.stdout.toString() + result.stderr.toString();
  expect(output).toContain('"event":"accepted","stage":"e2e_verify","outcome":"pass","next":"code_review"');
  const after = JSON.parse(readFileSync(f.statePath, "utf8"));
  expect(after.stage).toBe("code_review");
  expect(after.history.filter((entry: any) => entry.from === "e2e_verify")).toHaveLength(1);
  expect(after.history.some((entry: any) => entry.to === "test_fix")).toBe(false);
  expect(existsSync(f.marker)).toBe(false);
}, 120_000);

test("a new QA Task can report a genuinely unavailable environment without manufacturing a pass", () => {
  const f = legacyUnitFixture(), state = JSON.parse(readFileSync(f.statePath, "utf8"));
  state.stage = "e2e_verify"; writeFileSync(f.statePath, JSON.stringify(state));
  const evidence = join(f.dir, "e2e-results.md"); writeFileSync(evidence, "Device unavailable; real acceptance unverified, attempts and gap recorded.\n");
  writeFileSync(f.handoff, JSON.stringify({ stage: "e2e_verify", outcome: "unavailable", artifacts: { e2e_results: evidence } }));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ ...f.pending, stage: "e2e_verify", qa_self_fix: true }));
  const result = f.resume(), output = result.stdout.toString() + result.stderr.toString();
  expect(output).toContain('"event":"e2e_skip_requires_user"');
  expect(output).not.toContain("handoff_sent_back");
  expect(output).not.toContain('"outcome":"pass"');
  expect(JSON.parse(readFileSync(f.statePath, "utf8")).stage).toBe("e2e_verify");
  expect(existsSync(f.marker)).toBe(false);
});

test.each([false, true])("new QA unavailable needs evidence in the ordinary and test-loop routes (testLoop=%s)", testLoop => {
  const f = legacyUnitFixture(), state = JSON.parse(readFileSync(f.statePath, "utf8"));
  state.stage = "e2e_verify"; if (testLoop) state.route = "test_loop";
  writeFileSync(f.statePath, JSON.stringify(state));
  writeFileSync(f.handoff, JSON.stringify({ stage: "e2e_verify", outcome: "unavailable", artifacts: {} }));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ ...f.pending, stage: "e2e_verify", qa_self_fix: true }));
  const result = f.resume(), output = result.stdout.toString() + result.stderr.toString();
  expect(output).toContain("unavailable QA handoff must include its attempts and gaps as e2e_results");
  expect(output).toContain('"event":"handoff_sent_back","stage":"e2e_verify"');
  expect(JSON.parse(readFileSync(f.statePath, "utf8")).stage).toBe("e2e_verify");
});

test("an active QA Task with incomplete unavailable evidence is neither asked to skip nor sent back early", async () => {
  const f = legacyUnitFixture(), state = JSON.parse(readFileSync(f.statePath, "utf8"));
  state.stage = "e2e_verify"; writeFileSync(f.statePath, JSON.stringify(state));
  writeFileSync(f.handoff, JSON.stringify({ stage: "e2e_verify", outcome: "unavailable", artifacts: {} }));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ ...f.pending, stage: "e2e_verify", qa_self_fix: true }));
  const fake = join(f.dir, "fake-orca"); writeFileSync(fake, readFileSync(fake, "utf8").replace('"status":"completed"', '"status":"dispatched"'));
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", f.dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await Bun.sleep(700);
    expect(child.exitCode).toBeNull();
    child.kill(); await child.exited;
    const output = await new Response(child.stdout).text();
    expect(output).not.toContain("e2e_skip_requires_user");
    expect(output).not.toContain("handoff_sent_back");
    expect(JSON.parse(readFileSync(f.statePath, "utf8")).stage).toBe("e2e_verify");
    expect(JSON.parse(readFileSync(join(f.dir, "runner-pending.json"), "utf8")).task).toBe(f.pending.task);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test.each([true, false])("carried QA uses its frozen contract, while a legacy carried failure stays compatible (new=%s)", current => {
  const f = legacyUnitFixture(), state = JSON.parse(readFileSync(f.statePath, "utf8"));
  state.stage = "e2e_verify"; writeFileSync(f.statePath, JSON.stringify(state));
  rmSync(join(f.dir, "runner-pending.json"), { force: true });
  mkdirSync(join(f.dir, "handoffs"));
  const evidence = join(f.dir, "e2e.md"); writeFileSync(evidence, "Real test failed and is not repaired.\n");
  writeFileSync(join(f.dir, "handoffs", "carried-e2e_verify.json"), JSON.stringify({ stage: "e2e_verify", outcome: "fail", artifacts: { e2e_results: evidence } }));
  writeFileSync(join(f.dir, "carried-next.json"), JSON.stringify({ stage: "e2e_verify", from: "test_fix", through: [], after_history: state.history.length,
    task: f.pending.task, terminal: f.pending.terminal, dispatch_receipt: f.receipt, sent_at: f.pending.sent_at,
    ...(current ? { contract: { qa_self_fix: true } } : {}) }));
  const result = f.resume(), output = result.stdout.toString() + result.stderr.toString(), after = JSON.parse(readFileSync(f.statePath, "utf8"));
  if (current) {
    expect(output).toContain("finish the QA test/fix/retest loop");
    expect(output).toContain("carried_hand_in_not_used");
    expect(after.stage).toBe("e2e_verify");
    expect(after.history.some((entry: any) => entry.to === "test_fix")).toBe(false);
  } else {
    expect(output).toContain('"outcome":"fail","next":"test_fix"');
    expect(after.stage).toBe("test_fix");
  }
});


test("PR delivery refuses to omit the linked Issue closing reference", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-pr-issue-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", repo, ...args]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  git("init", "-q"); git("config", "user.name", "Workflow Test"); git("config", "user.email", "workflow@example.test");
  writeFileSync(join(repo, "app.txt"), "ready\n"); git("add", "app.txt"); git("commit", "-qm", "base");
  const head = git("rev-parse", "HEAD");
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "request"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8")); state.stage = "create_pr";
  const issue = join(dir, "issue.json");
  writeFileSync(issue, JSON.stringify({ url: "https://github.com/example/repo/issues/11", number: 11 }));
  state.artifacts.issue = { path: issue, sha256: createHash("sha256").update(readFileSync(issue)).digest("hex") };
  writeFileSync(statePath, JSON.stringify(state));
  const pr = join(dir, "pr.json"); writeFileSync(pr, JSON.stringify({ url: "https://github.com/example/repo/pull/10", head_commit: head }));
  const handoff = join(dir, "handoff.json");
  writeFileSync(handoff, JSON.stringify({ stage: "create_pr", outcome: "done", artifacts: { pr }, summary: "PR created" }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "create_pr", handoff,
    dispatch_receipt: join(dir, "receipt.json"), task: "task_pr", terminal: "term_worker", phase: "dispatched", sent_at: new Date().toISOString() }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_pr","status":"completed","result":"{\\"outcome\\":\\"succeeded\\",\\"reportedBy\\":\\"term_worker\\"}"}]}}'; exit 0; fi
exit 99
`);
  chmodSync(fakeOrca, 0o755);
  const fakeGh = join(dir, "gh");
  // GitHub does not answer the first time (a network hiccup); the read is asked again.
  const calls = join(dir, "gh-calls");
  writeFileSync(fakeGh, `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(calls)}, "x");
if (readFileSync(${JSON.stringify(calls)}, "utf8").length === 1) { console.error("error connecting to api.github.com"); process.exit(1); }
console.log(JSON.stringify({ url: "https://github.com/example/repo/pull/10", headRefOid: "${head}", headRefName: "test", state: "OPEN", body: "Implements the feature without an issue reference" }));
`);
  chmodSync(fakeGh, 0o755);
  const result = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir],
    { env: { ...process.env, ORCA_ADE_BIN: fakeOrca, PATH: `${dir}:${process.env.PATH}`, ORCA_WORKFLOW_RETRY_WAITS_MS: "10,10" } });
  expect(readFileSync(calls, "utf8").length).toBeGreaterThanOrEqual(2);
  expect(result.stdout.toString(), result.stderr.toString()).toContain('"event":"handoff_sent_back","stage":"create_pr"');
  expect(result.stdout.toString()).toContain("must include Closes #11");
  const unchanged = JSON.parse(readFileSync(statePath, "utf8"));
  expect(unchanged.stage).toBe("create_pr");
  expect(unchanged.artifacts.pr).toBeUndefined();
});

test("cleanup closes only this Run's completed accepted worker terminal", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-cleanup-"));
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const handoffs = join(dir, "handoffs"); mkdirSync(handoffs);
  const receipt = join(dir, "receipt.json");
  writeFileSync(receipt, JSON.stringify({ task: "task_done", terminal: "term_done" }));
  writeFileSync(join(handoffs, "accepted-1-spec.json"), JSON.stringify({ stage: "spec", accepted_at: new Date().toISOString(), dispatch_receipt: receipt }));
  const priorReceipt = join(dir, "prior-receipt.json");
  writeFileSync(priorReceipt, JSON.stringify({ task: "task_prior", terminal: "term_done" }));
  writeFileSync(join(handoffs, "accepted-2-plan.json"), JSON.stringify({ stage: "plan", accepted_at: new Date().toISOString(), dispatch_receipt: priorReceipt }));
  const marker = join(dir, "closed-terminal");
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh\nif [ "$1" = orchestration ]; then printf '%s\\n' '{"ok":true,"result":{"tasks":[{"id":"task_done","status":"completed"},{"id":"task_prior","status":"completed"},{"id":"task_other","status":"dispatched"}]}}'; exit 0; fi\nif [ "$1" = terminal ] && [ "$2" = close ]; then echo "$4 $5" >> '${marker}'; printf '%s\\n' '{"ok":true,"result":{"close":{"handle":"term_done"}}}'; exit 0; fi\nexit 99\n`);
  chmodSync(fakeOrca, 0o755);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1 }));
  writeFileSync(join(dir, "authors.json"), JSON.stringify({ PM: { terminal: "term_done", task: "task_done" } }));
  const retained = Bun.spawnSync([process.execPath, runner, "cleanup", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca } });
  expect(retained.exitCode, retained.stderr.toString()).toBe(0);
  expect(existsSync(marker)).toBe(false); // A settled task still owns a reusable terminal.
  writeFileSync(join(dir, "authors.json"), JSON.stringify({}));
  const first = Bun.spawnSync([process.execPath, runner, "cleanup", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca } });
  expect(first.exitCode, first.stderr.toString()).toBe(0);
  expect(readFileSync(marker, "utf8").trim().split("\n")).toEqual(["term_done --tab"]);
  expect(existsSync(join(dir, "terminal-cleanup", "task_done.json"))).toBe(true);
  const second = Bun.spawnSync([process.execPath, runner, "cleanup", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca } });
  expect(second.exitCode).toBe(0);
  expect(second.stdout.toString()).not.toContain("terminal_closed");
});

test("merge uses only the approved PR HEAD and confirms GitHub before completing", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-merge-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "request"]).exitCode).toBe(0);
  const prPath = join(dir, "pr.json"), approvalPath = join(dir, "approval.json"), statePath = join(dir, "workflow-state.json");
  const pr = { url: "https://github.com/example/repo/pull/10", head_commit: "ac33fb823ba4becace60e1d96aac0f77ba43f2b9" };
  writeFileSync(prPath, JSON.stringify(pr));
  const prSha = createHash("sha256").update(readFileSync(prPath)).digest("hex");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const writeApproval = (channel: string) => {
    writeFileSync(approvalPath, JSON.stringify({ run_id: state.run_id, stage: "merge_approval", decision: "workflow_merge_approved", actor: "owner", channel,
      source_text: "可以合", source_time: "2026-09-29T08:00:00.000Z", subject: { pr: prSha, pr_url: pr.url, head_commit: pr.head_commit } }));
    state.artifacts.merge_approval = { path: approvalPath, sha256: createHash("sha256").update(readFileSync(approvalPath)).digest("hex") };
    writeFileSync(statePath, JSON.stringify(state));
  };
  state.stage = "merge";
  state.artifacts.pr = { path: prPath, sha256: prSha };
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_test", worktree: dir, poll_seconds: 1 }));
  const marker = join(dir, "merged"), fakeGh = join(dir, "gh");
  // A hand-written email approval without the recorded Gmail reply must not reach GitHub.
  writeApproval("email");
  writeFileSync(fakeGh, `#!/bin/sh\nif [ "$1 $2" = "pr merge" ]; then touch '${marker}'; exit 0; fi\nexit 99\n`);
  chmodSync(fakeGh, 0o755);
  const unclear = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  expect(unclear.exitCode).toBe(1);
  expect(unclear.stderr.toString()).toContain("lacks its mail record");
  expect(existsSync(marker)).toBe(false);
  writeApproval("conversation");
  const view = (head: string, merged: boolean) => JSON.stringify({ url: pr.url, headRefOid: head, state: merged ? "MERGED" : "OPEN",
    mergeStateStatus: "CLEAN", statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }], mergeCommit: merged ? { oid: "mergedcommit" } : null });
  writeFileSync(fakeGh, `#!/bin/sh\nif [ "$1 $2" = "pr view" ]; then echo '${view("wronghead", false)}'; exit 0; fi\nif [ "$1 $2" = "pr merge" ]; then touch '${marker}'; exit 0; fi\nexit 99\n`);
  chmodSync(fakeGh, 0o755);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  const rejected = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env });
  expect(rejected.exitCode).toBe(1);
  expect(rejected.stderr.toString()).toContain("changes beyond the approved commit");
  expect(existsSync(marker)).toBe(false);
  // GitHub refuses the merge unless it is pinned to the approved HEAD, so a push after the check cannot slip in.
  writeFileSync(fakeGh, `#!/bin/sh\nif [ "$1 $2" = "pr view" ]; then if [ -e '${marker}' ]; then echo '${view(pr.head_commit, true)}'; else echo '${view(pr.head_commit, false)}'; fi; exit 0; fi\nif [ "$1 $2" = "pr merge" ]; then case "$*" in *"--match-head-commit ${pr.head_commit}"*) touch '${marker}'; exit 0;; esac; echo 'head not pinned' >&2; exit 1; fi\nexit 99\n`);
  const accepted = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env });
  expect(accepted.exitCode, accepted.stderr.toString()).toBe(0);
  expect(existsSync(marker)).toBe(true);
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("complete");
  expect(JSON.parse(readFileSync(join(dir, "delivery", "merge.json"), "utf8")).head_commit).toBe(pr.head_commit);
});

test("at an approval stop the coordinator's notify queues one version-bound Gmail agent request, and the runner sends nothing itself", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-agent-mail-"));
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const spec = join(dir, "spec.md"), plan = join(dir, "plan.md");
  writeFileSync(spec, "# Spec\n\n## 给用户的摘要\n\n导出按钮加到工具栏，点一下下载 CSV。\n\n## 原始目标\n\n细节\n");
  writeFileSync(plan, "# Plan\n\n## 给用户的摘要\n\n改前端一处、加两条测试。\n\n## 实施顺序与任务依赖\n\n细节\n");
  const issue = join(dir, "issue.json"); writeFileSync(issue, JSON.stringify({ url: "https://github.com/example/repo/issues/11", number: 11 }));
  const specSha = createHash("sha256").update(readFileSync(spec)).digest("hex"), planSha = createHash("sha256").update(readFileSync(plan)).digest("hex");
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_test", worktree: dir, poll_seconds: 1, mail_to: "owner@example.test", mail_delay_seconds: 60 }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "one-line requirement", stage: "implementation_approval", artifacts: { spec: { path: spec, sha256: specSha }, plan: { path: plan, sha256: planSha }, issue: { path: issue, sha256: "issue-v1" } } }));
  const stopped = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir]);
  expect(stopped.exitCode, stopped.stderr.toString()).toBe(0);
  expect(JSON.parse(stopped.stdout.toString().trim().split("\n").at(-1)!)).toMatchObject({ event: "approval_pending", notify: `bun ${runner} notify --run-dir ${dir}` });
  expect(existsSync(join(dir, "mail"))).toBe(false); // the runner itself mails nothing
  const notifyStarted = Date.now();
  for (let i = 0; i < 2; i++) {
    const result = Bun.spawnSync([process.execPath, runner, "notify", "--run-dir", dir]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  }
  const requests = readdirSync(join(dir, "mail"));
  expect(requests).toHaveLength(1);
  const request = JSON.parse(readFileSync(join(dir, "mail", requests[0]), "utf8"));
  expect(request).toMatchObject({ kind: "approval", status: "pending_agent_send", to: "owner@example.test", subject: { spec: specSha, plan: planSha } });
  // The user gets a minute to answer in conversation before the email goes out.
  // A minute after the notify that wrote it, measured against the notify's own time span so a slow machine cannot fail it.
  const sendAfter = Date.parse(request.send_after);
  expect(sendAfter).toBeGreaterThanOrEqual(notifyStarted + 60_000); expect(sendAfter).toBeLessThanOrEqual(Date.now() + 60_000);
  // The email is readable on a phone: the reviewed plain-language summaries, the choices and a GitHub link; no paths or hashes.
  expect(request.title).toBe("【需要你决定】是否批准开始写代码｜Spec"); // the Spec's own title names the requirement
  const body = readFileSync(request.content_path, "utf8");
  expect(body).toContain("【需要你决定】是否批准开始写代码");
  expect(body).toContain("导出按钮加到工具栏，点一下下载 CSV。");
  expect(body).toContain("改前端一处、加两条测试。");
  expect(body).toContain("https://github.com/example/repo/issues/11");
  expect(body).toContain("同意");
  expect(body).not.toContain(dir);
  expect(body).not.toContain("SHA256");
});

test("a recorded email reply waits for the coordinator's reading, then the approved merge goes ahead", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-mail-approval-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "request"]).exitCode).toBe(0);
  const prPath = join(dir, "pr.json"), statePath = join(dir, "workflow-state.json");
  const pr = { url: "https://github.com/example/repo/pull/10", head_commit: "ac33fb823ba4becace60e1d96aac0f77ba43f2b9" };
  writeFileSync(prPath, JSON.stringify(pr));
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "merge_approval";
  state.artifacts.pr = { path: prPath, sha256: createHash("sha256").update(readFileSync(prPath)).digest("hex") };
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_test", worktree: dir, poll_seconds: 1, mail_to: "owner@example.test" }));
  const marker = join(dir, "merged"), fakeGh = join(dir, "gh");
  const view = (merged: boolean) => JSON.stringify({ url: pr.url, headRefOid: pr.head_commit, state: merged ? "MERGED" : "OPEN",
    mergeStateStatus: "CLEAN", statusCheckRollup: [] /* a repository without CI can still be merged */, mergeCommit: merged ? { oid: "mergedcommit" } : null });
  writeFileSync(fakeGh, `#!/bin/sh\nif [ "$1 $2" = "pr view" ]; then if [ -e '${marker}' ]; then echo '${view(true)}'; else echo '${view(false)}'; fi; exit 0; fi\nif [ "$1 $2" = "pr merge" ]; then touch '${marker}'; exit 0; fi\nexit 99\n`);
  chmodSync(fakeGh, 0o755);
  const resume = () => Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  expect(resume().stdout.toString()).toContain("approval_pending");
  expect(Bun.spawnSync([process.execPath, runner, "notify", "--run-dir", dir]).exitCode).toBe(0);
  const [name] = readdirSync(join(dir, "mail")).filter(x => x.startsWith("approval-")), requestPath = join(dir, "mail", name);
  const reply = () => writeFileSync(requestPath, JSON.stringify({ ...JSON.parse(readFileSync(requestPath, "utf8")), status: "sent",
    gmail_message_id: "sent-1", gmail_thread_id: "thread-1", claimed_at: "2026-09-29T07:59:00.000Z", sent_at: "2026-09-29T08:00:00.000Z",
    reply: { message_id: "reply-1", thread_id: "thread-1", received_at: "2026-09-29T08:05:00.000Z", from: "Owner <owner@example.test>", body: "可以，合吧" } }));
  reply();
  // The runner does not act on the email itself; it shows the coordinator the user's words.
  const waiting = resume();
  expect(waiting.exitCode, waiting.stderr.toString()).toBe(0);
  expect(waiting.stdout.toString()).toContain("email_reply_pending");
  expect(waiting.stdout.toString()).toContain("可以，合吧");
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("merge_approval");
  const approve = Bun.spawnSync([process.execPath, ctl, "approve", "--run-dir", dir, "--mail-request", requestPath, "--decision", "workflow_merge_approved"]);
  expect(approve.exitCode, approve.stderr.toString()).toBe(0);
  // The user writes again in the thread after the approval was recorded; the approving reply is still there.
  const grown = JSON.parse(readFileSync(requestPath, "utf8"));
  writeFileSync(requestPath, JSON.stringify({ ...grown, earlier_replies: [grown.reply],
    reply: { message_id: "reply-2", thread_id: "thread-1", received_at: "2026-09-29T09:00:00.000Z", from: "Owner <owner@example.test>", body: "同意合入" } }));
  const accepted = resume();
  expect(accepted.exitCode, accepted.stderr.toString()).toBe(0);
  expect(existsSync(marker)).toBe(true);
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("complete");
});

test("at merge time one mail carries the whole delivery report and the merge decision", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-mail-sync-"));
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const report = join(dir, "delivery.md"), pr = join(dir, "pr.json");
  writeFileSync(report, "# 交付报告\n\n## 给用户的摘要\n\n做完了。\n\n## 验证\n\n真机通过。\n");
  writeFileSync(pr, JSON.stringify({ url: "https://github.com/example/repo/pull/1", head_commit: "abcdef1234567890" }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_test", worktree: dir, poll_seconds: 1, mail_to: "owner@example.test" }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "one-line request", stage: "merge_approval", artifacts: { delivery: { path: report, sha256: "delivery-v1" }, pr: { path: pr, sha256: "pr-v1" } } }));
  for (let i = 0; i < 2; i++) {
    const result = Bun.spawnSync([process.execPath, runner, "mail-sync", "--run-dir", dir]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  }
  const requests = readdirSync(join(dir, "mail")).map(name => JSON.parse(readFileSync(join(dir, "mail", name), "utf8")));
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ kind: "approval", title: "【交付报告】是否合入这次改动｜one-line request" });
  expect(requests.find(request => request.kind === "approval")?.subject).toEqual({ pr: "pr-v1", pr_url: "https://github.com/example/repo/pull/1", head_commit: "abcdef1234567890" });
  const mergeBody = readFileSync(requests.find(request => request.kind === "approval")!.content_path, "utf8");
  expect(mergeBody).toContain("【交付报告】请看完后决定是否合入这次改动");
  expect(mergeBody).toContain("## 验证\n\n真机通过。");
  expect(mergeBody).toContain("PR：https://github.com/example/repo/pull/1（提交 abcdef1）");
  expect(mergeBody).toContain("我自己合入");
});

test("start rejects a Run bound to a different coordinator before initializing workflow state", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-coordinator-"));
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh\nif [ "$1" = terminal ]; then printf '%s\\n' '{"ok":true,"result":{"terminal":{"worktreePath":"${dir}"}}}'; exit 0; fi\nif [ "$1" = orchestration ] && [ "$2" = run-show ]; then printf '%s\\n' '{"ok":true,"result":{"run":{"id":"run_test","coordinator_handle":"term_other"}}}'; exit 0; fi\nexit 99\n`);
  chmodSync(fakeOrca, 0o755);
  const result = Bun.spawnSync([process.execPath, runner, "start", "--run-dir", dir, "--worktree", dir, "--coordinator", "term_expected", "--orca-run", "run_test", "--request", "one-line request"], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca } });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("coordinator is term_other, expected term_expected");
  expect(existsSync(join(dir, "workflow-state.json"))).toBe(false);
});

test("start skips mail when the mail config has no recipient", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-no-mail-"));
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const home = join(dir, "home"); mkdirSync(join(home, ".config/orca-feature-workflow"), { recursive: true });
  writeFileSync(join(home, ".config/orca-feature-workflow/mail.json"), JSON.stringify({ delay_minutes: 1 }));
  expect(Bun.spawnSync(["git", "init", "-q", dir]).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "baseline"]).exitCode).toBe(0);
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh\nif [ "$1" = terminal ]; then printf '%s\\n' '{"ok":true,"result":{"terminal":{"worktreePath":"${dir}"}}}'; exit 0; fi\nif [ "$1" = orchestration ] && [ "$2" = run-show ]; then printf '%s\\n' '{"ok":true,"result":{"run":{"id":"run_test","coordinator_handle":"term_expected"}}}'; exit 0; fi\nexit 99\n`);
  chmodSync(fakeOrca, 0o755);
  const { ORCA_WORKFLOW_MAIL_TO: _, ...env } = process.env;
  // An invalid poll interval stops start right after the recipient is resolved, before the runner loop.
  const result = Bun.spawnSync([process.execPath, runner, "start", "--run-dir", dir, "--worktree", dir, "--coordinator", "term_expected", "--orca-run", "run_test", "--request", "one-line request", "--poll-seconds", "0"], { env: { ...env, HOME: home, ORCA_ADE_BIN: fakeOrca } });
  expect(result.stderr.toString()).not.toContain("invalid workflow mail recipient config");
  expect(result.stderr.toString()).toContain("--poll-seconds must be 1..60");
});

test("a newly started resident Run is marked for runner supervision", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-resident-start-"));
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts"), fake = join(dir, "orca");
  expect(Bun.spawnSync(["git", "init", "-q", dir]).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.test",
    "commit", "--allow-empty", "-qm", "baseline"]).exitCode).toBe(0);
  writeFileSync(fake, `#!/bin/sh\nif [ "$1" = terminal ]; then echo '{"ok":true,"result":{"terminal":{"worktreePath":"${dir}"}}}'; exit 0; fi\nif [ "$1" = orchestration ] && [ "$2" = run-show ]; then echo '{"ok":true,"result":{"run":{"id":"run_test","coordinator_handle":"term_expected"}}}'; exit 0; fi\nexit 99\n`);
  chmodSync(fake, 0o755);
  Bun.spawnSync([process.execPath, runner, "start", "--run-dir", dir, "--worktree", dir, "--coordinator", "term_expected",
    "--orca-run", "run_test", "--request", "one-line request", "--poll-seconds", "1"],
  { env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_WORKFLOW_MAIL_TO: "" }, timeout: 300_000 });
  expect(JSON.parse(readFileSync(join(dir, "runner.json"), "utf8")).resident).toBe(true);
  const recorded = JSON.parse(readFileSync(join(dir, "runner.json"), "utf8")).worktree_identity;
  expect(recorded).toMatchObject({ dev: expect.any(Number), ino: expect.any(Number) });
});

test("implementation dispatches two independent Plan packages as separate Orca Tasks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-parallel-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  const git = Bun.spawnSync(["git", "init", "-q", repo]);
  expect(git.exitCode, git.stderr.toString()).toBe(0);
  const commit = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "baseline"]);
  expect(commit.exitCode, commit.stderr.toString()).toBe(0);
  const plan = join(dir, "plan.md");
  writeFileSync(plan, `# Plan\n\n\`\`\`workflow-work-packages\n${JSON.stringify({ version: 1, integration_owner: "coordinator", tasks: [
    { id: "TASK-01", description: "API", depends_on: [], owned_paths: ["api.py"], validation: ["check API"] },
    { id: "TASK-02", description: "UI", depends_on: [], owned_paths: ["ui.py"], validation: ["check UI"] },
  ] })}\n\`\`\`\n`);
  const digest = createHash("sha256").update(readFileSync(plan)).digest("hex");
  const flowFile = join(dir, "workflow.yaml");
  writeFileSync(flowFile, readFileSync(resolve(import.meta.dir, "../workflow.yaml"), "utf8")
    .replace("\n  RD:\n", "\n  Builder:\n").replace("    provider: auto\n", "    provider: claude\n")  // auto is RD's alone
    .replace("reuse: [PM, DR, RD, Maintainer]", "reuse: [PM, DR, Builder, Maintainer]"));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "one-line requirement", stage: "implement", repo_path: repo, workflow_source: flowFile, artifacts: { plan: { path: plan, sha256: digest } } }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1, worker_agent: "codex" }));
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
const args=process.argv.slice(2); const action=args[0]+" "+args[1];
const arg=(name)=>{ const i=args.indexOf(name); return i<0 ? undefined : args[i+1]; };
const spec=arg("--spec") || arg("--title") || ""; const id=spec.includes("TASK-01") ? "one" : "two";
let result;
if(action==="terminal create") { appendFileSync(process.env.TITLES, arg("--title")+String.fromCharCode(10)); result={terminal:{handle:"term_"+id,ptyId:"pty_"+id,incarnationId:"launch1"}}; }
else if(action==="terminal show") result={terminal:{handle:arg("--terminal"),connected:true,writable:true,agentIdentity:"codex",worktreePath:${JSON.stringify(repo)},ptyId:"pty_"+arg("--terminal").slice(5),incarnationId:"launch1"}};
else if(action==="terminal read") result={terminal:{tail:["  ⏵⏵ bypass permissions on (shift+tab to cycle)"]}};
else if(action==="terminal rename") result={};
else if(action==="orchestration task-create") result={task:{id:"task_"+id}};
else if(action==="orchestration dispatch") result={dispatch:{id:"dispatch_"+arg("--task")},preamble:"work"};
else if(action==="terminal wait") result={wait:{satisfied:true,status:"running"}};
else if(action==="terminal send") result={send:{prompt:{stages:["turn_started"]}}};
else if(action==="orchestration task-list") result={tasks:[{id:"task_one",status:"dispatched"},{id:"task_two",status:"dispatched"}]};
else { process.exit(9); }
console.log(JSON.stringify({ok:true,result}));
`);
  chmodSync(fakeOrca, 0o755);
  const modelDir = join(dir, "codex-home"); mkdirSync(modelDir);
  writeFileSync(join(modelDir, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6.1-sol", visibility: "list", priority: 1 }] }));
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const child = Bun.spawn([process.execPath, runner, "resume", "--run-dir", dir], { stdout: "pipe", stderr: "pipe", env: { ...process.env, CODEX_HOME: modelDir, ORCA_ADE_BIN: fakeOrca, ORCA_DISPATCH_RECEIPT_DIR: join(dir, "receipts"), TITLES: join(dir, "titles") } });
  let progress: any;
  try {
    for (let i = 0; i < 1200; i++) { // up to 60 s: a busy container (another Run building) starts the runner slowly
      await Bun.sleep(50);
      const file = join(dir, "parallel-implementation.json");
      if (existsSync(file)) progress = JSON.parse(readFileSync(file, "utf8"));
      if (progress?.packages?.["TASK-01"]?.phase === "dispatched" && progress?.packages?.["TASK-02"]?.phase === "dispatched") break;
      if (child.exitCode !== null) break;
    }
    expect(progress?.packages?.["TASK-01"]?.task).toBe("task_one");
    expect(progress?.packages?.["TASK-02"]?.task).toBe("task_two");
    expect(progress?.packages?.["TASK-01"]?.agent).toBe("codex");
    expect(progress?.packages?.["TASK-01"]?.model).toBe("gpt-6.1-sol");
    expect(progress?.packages?.["TASK-01"]?.terminal).not.toBe(progress?.packages?.["TASK-02"]?.terminal);
    expect(readFileSync(join(dir, "titles"), "utf8")).toContain("Builder TASK-01 · one-line requirement");
    expect(existsSync(join(dir, "runner-pending.json"))).toBe(false);
    // A package worker is told the same.
    expect(readFileSync(progress.packages["TASK-01"].task_file, "utf8")).toContain("Running the unit tests after every small change takes a lot of time");
  // A work package gets the same rules on solving problems, stopping and where its files go as any developer.
  for (const rule of ["the superpowers systematic-debugging skill", "after three rounds of repair and retest", "The Run directory holds only the files this workflow asks you for", "/repo/.orca-tmp", "make it within the files you own"])
    expect(readFileSync(progress.packages["TASK-01"].task_file, "utf8")).toContain(rule);
    expect(readFileSync(progress.packages["TASK-01"].task_file, "utf8")).toContain("Do not run an endless foreground command");
  } finally { child.kill(); await child.exited; }

  // A previous runner closed the terminal, then died before recording the quota mark.
  const quotaDir = join(dir, "quota-switches"), cleanupDir = join(dir, "terminal-cleanup");
  mkdirSync(quotaDir); mkdirSync(cleanupDir);
  const first = progress.packages["TASK-01"], until = new Date(Date.now() + 60 * 60_000).toISOString();
  writeFileSync(join(quotaDir, `${createHash("sha256").update(first.task).digest("hex")}.json`), JSON.stringify({
    task: first.task, stage: "implement TASK-01", terminal: first.terminal, agent: first.agent, until,
    line: "usage limit reached", run: "run_test", dispatch_receipt: first.dispatch_receipt,
  }));
  writeFileSync(join(cleanupDir, `${first.task}.json`), JSON.stringify({ task: first.task, terminal: first.terminal, closed_at: new Date().toISOString() }));
  const questions=join(dir,"coordinator-questions");mkdirSync(questions);
  const dispatch=JSON.parse(readFileSync(first.dispatch_receipt,"utf8")).dispatch;
  writeFileSync(join(questions,"bb12.json"),JSON.stringify({id:"bb12",run_id:"run_test",stage:"implement",status:"answered",text:"包内是否保留现有数据？",answer_text:"保留并补齐检查",answer_receipt:"package-answer",waiting_workers:[{task:first.task,dispatch,terminal:first.terminal}]}));
  const quotaFile = join(dir, "quota.json");
  const recovered = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], {
    env: { ...process.env, HOME: dir, ORCA_ADE_BIN: fakeOrca, ORCA_WORKFLOW_QUOTA_FILE: quotaFile, TITLES: join(dir, "titles") }, timeout: 300_000,
  });
  expect(recovered.stderr.toString()).toContain("TASK-01"); // The failed package awaits an explicit redo.
  expect(JSON.parse(readFileSync(join(dir, "parallel-implementation.json"), "utf8")).packages["TASK-01"].phase).toBe("failed");
  expect(JSON.parse(readFileSync(quotaFile, "utf8")).codex.until).toBe(until);
  expect(JSON.parse(readFileSync(join(dir,"late-answers.json"),"utf8"))).toContainEqual({stage:"implement",package:"TASK-01",question:"coordinator-user:bb12: 包内是否保留现有数据？",answer:"保留并补齐检查"});
});

test("integration pending is checked before package ownership so it can edit shared files", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-integration-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "baseline"]).exitCode).toBe(0);
  const plan = join(dir, "plan.md");
  writeFileSync(plan, `\`\`\`workflow-work-packages\n${JSON.stringify({ version: 1, integration_owner: "coordinator", tasks: [
    { id: "TASK-01", description: "API", depends_on: [], owned_paths: ["api.py"], validation: ["check"] },
    { id: "TASK-02", description: "UI", depends_on: [], owned_paths: ["ui.py"], validation: ["check"] },
  ] })}\n\`\`\`\n`);
  const digest = createHash("sha256").update(readFileSync(plan)).digest("hex");
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "request", stage: "implement", repo_path: repo, artifacts: { plan: { path: plan, sha256: digest } } }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
  writeFileSync(join(dir, "parallel-implementation.json"), JSON.stringify({ plan_sha256: digest, baseline_dirty: {}, packages: { "TASK-01": { phase: "completed" }, "TASK-02": { phase: "completed" } } }));
  writeFileSync(join(repo, "shared.py"), "integration edit\n");
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "implement", phase: "dispatching", handoff: join(dir, "handoff.json") }));
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("dispatch outcome unknown");
  expect(result.stderr.toString()).not.toContain("unowned path");
});

test("package ownership is checked once, so an R&D evidence rework after integration is not blocked", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-rework-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "baseline"]).exitCode).toBe(0);
  const plan = join(dir, "plan.md");
  writeFileSync(plan, `\`\`\`workflow-work-packages\n${JSON.stringify({ version: 1, integration_owner: "coordinator", tasks: [
    { id: "TASK-01", description: "API", depends_on: [], owned_paths: ["api.py"], validation: ["check"] },
    { id: "TASK-02", description: "UI", depends_on: [], owned_paths: ["ui.py"], validation: ["check"] },
  ] })}\n\`\`\`\n`);
  const digest = createHash("sha256").update(readFileSync(plan)).digest("hex");
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "request", stage: "implement", repo_path: repo, artifacts: { plan: { path: plan, sha256: digest } } }));
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, "#!/bin/sh\nexit 99\n"); chmodSync(fake, 0o755);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
  const progressFile = join(dir, "parallel-implementation.json");
  writeFileSync(progressFile, JSON.stringify({ plan_sha256: digest, baseline_dirty: {}, packages: { "TASK-01": { phase: "completed" }, "TASK-02": { phase: "completed" } } }));
  writeFileSync(join(repo, "api.py"), "package edit\n");
  writeFileSync(join(repo, "TODO.md"), "a line the coordinator added\n"); // owned by no package
  const resume = () => Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake } });
  resume(); // Checks package ownership, then fails to dispatch integration against the fake Orca.
  expect(JSON.parse(readFileSync(progressFile, "utf8")).ownership_verified_at).toBeString();
  // A path no package owns is reported for the integration worker to check, not a reason to stop.
  expect(JSON.parse(readFileSync(progressFile, "utf8")).outside_changes).toEqual(["TODO.md"]);
  // Integration edited a shared file, then validation required an implementation rework.
  rmSync(join(dir, "runner-pending.json"), { force: true });
  writeFileSync(join(repo, "shared.py"), "integration edit\n");
  expect(resume().stderr.toString()).not.toContain("unowned path");
});

test("parallel dispatch resumes a verified original receipt without creating another Task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-parallel-recover-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "baseline"]).exitCode).toBe(0);
  const plan = join(dir, "plan.md");
  writeFileSync(plan, `\`\`\`workflow-work-packages\n${JSON.stringify({ version: 1, integration_owner: "coordinator", tasks: [
    { id: "TASK-01", description: "A", depends_on: [], owned_paths: ["a.txt"], validation: ["check"] },
    { id: "TASK-02", description: "B", depends_on: [], owned_paths: ["b.txt"], validation: ["check"] },
  ] })}\n\`\`\`\n`);
  const digest = createHash("sha256").update(readFileSync(plan)).digest("hex");
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "request", stage: "implement", repo_path: repo, artifacts: { plan: { path: plan, sha256: digest } } }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
  const receipt = join(dir, "original-receipt.json");
  writeFileSync(receipt, JSON.stringify({ run: "run_test", from: "term_coordinator", worktree: `path:${repo}`, state: "turn_started", task: "task_original", dispatch: "ctx_original", terminal: "term_original", turn_started: true, agent: "codex", model: "gpt-6-sol" }));
  writeFileSync(join(dir, "parallel-implementation.json"), JSON.stringify({ plan_sha256: digest, baseline_dirty: {}, packages: {
    "TASK-01": { id: "TASK-01", phase: "dispatching", handoff: join(dir, "a-handoff.json"), task_file: join(dir, "a-task.txt"), dispatch_receipt: receipt },
    "TASK-02": { id: "TASK-02", phase: "completed", handoff: join(dir, "b-handoff.json"), task_file: join(dir, "b-task.txt") },
  } }));
  const marker = join(dir, "duplicate-dispatch");
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh
if [ "$1" = orchestration ] && [ "$2" = task-list ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_original","run_id":"run_test","created_by_terminal_handle":"term_coordinator","status":"dispatched","dispatch_id":"ctx_original","assignee_handle":"term_original"}]}}'; exit 0; fi
if [ "$1" = orchestration ] && [ "$2" = dispatch-show ]; then echo '{"ok":true,"result":{"dispatch":{"id":"ctx_original","run_id":"run_test","task_id":"task_original","creator_handle":"term_coordinator","assignee_handle":"term_original"}}}'; exit 0; fi
touch '${marker}'; exit 99
`);
  chmodSync(fakeOrca, 0o755);
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    // The Run's own one-second rest: the marker is read after the receipt is taken up and before the runner's next round asks Orca anything else.
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fakeOrca, ORCA_WORKFLOW_POLL_MS: "1000" } });
  let progress: any;
  try {
    for (let i = 0; i < 1200; i++) {
      await Bun.sleep(50);
      progress = JSON.parse(readFileSync(join(dir, "parallel-implementation.json"), "utf8"));
      if (progress.packages["TASK-01"].phase === "dispatched" || child.exitCode !== null) break;
    }
    expect(progress.packages["TASK-01"]).toMatchObject({ phase: "dispatched", task: "task_original", terminal: "term_original", agent: "codex", model: "gpt-6-sol" });
    expect(existsSync(marker)).toBe(false);
  } finally { child.kill(); await child.exited; }
});

test("a delivery report handed in with the PR settles the report step without another dispatch", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-pr-report-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  const git = (...args: string[]) => { const r = Bun.spawnSync(["git", "-C", repo, ...args]); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
  git("init", "-q"); git("config", "user.name", "T"); git("config", "user.email", "t@example.test");
  writeFileSync(join(repo, "app.txt"), "reviewed code\n"); git("add", "."); git("commit", "-qm", "reviewed");
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json"), head = git("rev-parse", "HEAD"), tree = git("rev-parse", "HEAD^{tree}");
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_pr","status":"completed","result":"{\\"outcome\\":\\"succeeded\\",\\"reportedBy\\":\\"term_worker\\"}"}]}}'; exit 0; fi
if [ "$1 $2" = "terminal close" ]; then echo '{"ok":true,"result":{"closed":1}}'; exit 0; fi
exit 99
`);
  chmodSync(fakeOrca, 0o755);
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho '${JSON.stringify({ url: "https://github.com/example/repo/pull/10", headRefOid: head, headRefName: "f", state: "OPEN", body: "no issue" })}'\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const pr = join(dir, "pr.json"); writeFileSync(pr, JSON.stringify({ url: "https://github.com/example/repo/pull/10", head_commit: head }));
  const delivery = join(dir, "delivery.md"); writeFileSync(delivery, "# 交付报告\n\nPR: https://github.com/example/repo/pull/10\n");
  const handIn = (artifacts: Record<string, string>, verified: Record<string, unknown>) => {
    writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), stage: "create_pr" })); // no linked Issue here
    writeFileSync(join(dir, "verified-trees.json"), JSON.stringify({ unit_tree: tree, review_tree: tree, ...verified }));
    const handoff = join(dir, "handoff.json"); writeFileSync(handoff, JSON.stringify({ stage: "create_pr", outcome: "done", artifacts }));
    writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "create_pr", handoff, dispatch_receipt: join(dir, "receipt.json"),
      task: "task_pr", terminal: "term_worker", phase: "dispatched", sent_at: new Date().toISOString() }));
    const r = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca, PATH: `${dir}:${process.env.PATH}` }, timeout: 30_000 });
    return r.stdout.toString() + r.stderr.toString();
  };

  // Without a report the step is dispatched on its own, as before.
  const alone = handIn({ pr }, {});
  expect(alone).toContain('"event":"accepted","stage":"create_pr"');
  expect(alone).not.toContain('"stage":"report","outcome":"done"');
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("report");

  // With the report: both steps are settled from the one hand-in and the Run waits for the merge decision.
  const together = handIn({ pr, delivery }, {});
  expect(together).toContain('"event":"accepted","stage":"report","outcome":"done","next":"merge_approval","with":"create_pr"');
  expect(together).not.toContain('"event":"ignored_artifacts"');
  const after = JSON.parse(readFileSync(statePath, "utf8"));
  expect(after.artifacts.delivery.path).toBe(delivery);
  expect(after.history.slice(-2).map((entry: any) => entry.from)).toEqual(["create_pr", "report"]);

  const notUsed = (why: string, output: string) => {
    expect(output).toContain(`"event":"report_with_pr_not_used","why":"${why}"`);
    expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("report");
  };
  const clean = () => writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), artifacts: {}, skip_intents: undefined }));
  // A change let through without the full checks, whenever it was recorded, must be named in the report the user decides on.
  clean();
  const letThrough = { accepted_changes: [{ stage: "docs_update", paths: ["tools/gen.sh"], decision: "ignore", reason: "a script", at: "t" }] };
  notUsed("it does not name every file of the changes let through without the full checks", handIn({ pr, delivery }, letThrough));
  writeFileSync(delivery, "# 交付报告\n\n未重测放行：tools/gen.sh\n");
  clean();
  expect(handIn({ pr, delivery }, letThrough)).toContain('"stage":"report","outcome":"done","next":"merge_approval","with":"create_pr"');
  // The coordinator's stop before the report, or a planned skip of it, is acted on at that step: the shortcut steps aside.
  clean();
  writeFileSync(join(dir, "coordinator-stage-hold.json"), JSON.stringify({ status: "pending", target_stage: "report", decision_id: "d1", reason: "look first" }));
  notUsed("the coordinator asked to stop before the report", handIn({ pr, delivery }, {}));
  rmSync(join(dir, "coordinator-stage-hold.json")); rmSync(join(dir, "coordinator-hold.json"), { force: true });
  clean();
  writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), skip_intents: [{ remaining: ["report"] }] }));
  notUsed("a skip is planned for the report", handIn({ pr, delivery }, {}));
  // A skipped step the report does not name with its audit values.
  clean();
  mkdirSync(join(dir, "skip", "results"), { recursive: true });
  writeFileSync(join(dir, "skip", "results", "one.json"), JSON.stringify({ id: "one", run_id: "run_test", stage: "docs_review", status: "carried", gap: "docs not re-reviewed",
    authorization: { proposal_id: "p1", user_source: { source_id: "msg_42" } }, recorded_at: "t" }));
  notUsed("it leaves out a skipped or carried step", handIn({ pr, delivery }, {}));
});

test("PR handoff checks GitHub identity without reopening QA or CR after documentation", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-shipped-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  const git = (...args: string[]) => { const r = Bun.spawnSync(["git", "-C", repo, ...args]); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
  git("init", "-q"); git("config", "user.name", "T"); git("config", "user.email", "t@example.test");
  writeFileSync(join(repo, "app.txt"), "reviewed code\n"); git("add", "."); git("commit", "-qm", "reviewed");
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), stage: "create_pr" })); // no linked Issue here
  // The tree that passed the unit tests and the code review.
  const tree = git("rev-parse", "HEAD^{tree}");
  writeFileSync(join(dir, "verified-trees.json"), JSON.stringify({ unit_tree: tree, review_tree: tree }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_pr","status":"completed","result":"{\\"outcome\\":\\"succeeded\\",\\"reportedBy\\":\\"term_worker\\"}"}]}}'; exit 0; fi
if [ "$1 $2" = "terminal close" ]; then echo '{"ok":true,"result":{"closed":1}}'; exit 0; fi
exit 99
`);
  chmodSync(fakeOrca, 0o755);
  const handIn = () => {
    const head = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "gh"), `#!/bin/sh\necho '${JSON.stringify({ url: "https://github.com/example/repo/pull/10", headRefOid: head, headRefName: "f", state: "OPEN", body: "Closes #11" })}'\n`);
    chmodSync(join(dir, "gh"), 0o755);
    const pr = join(dir, "pr.json"); writeFileSync(pr, JSON.stringify({ url: "https://github.com/example/repo/pull/10", head_commit: head }));
    const handoff = join(dir, "handoff.json"); writeFileSync(handoff, JSON.stringify({ stage: "create_pr", outcome: "done", artifacts: { pr } }));
    writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "create_pr", handoff, dispatch_receipt: join(dir, "receipt.json"),
      task: "task_pr", terminal: "term_worker", phase: "dispatched", sent_at: new Date().toISOString() }));
  };
  const resume = (...extra: string[]) => Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir, ...extra],
    { env: { ...process.env, ORCA_ADE_BIN: fakeOrca, PATH: `${dir}:${process.env.PATH}` } });

  const atCreatePr = () => writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), stage: "create_pr" }));

  writeFileSync(join(repo, "app.txt"), "agent-approved delivery\n"); git("commit", "-qam", "delivery");
  handIn(); const moved = resume();
  expect(moved.stdout.toString(), moved.stderr.toString()).toContain('"event":"accepted","stage":"create_pr"');
  expect(moved.stdout.toString()).not.toContain('"event":"check_again"');
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("report");
  atCreatePr(); handIn();
  writeFileSync(join(dir, "pr.json"), JSON.stringify({ url: "https://github.com/example/repo/pull/10", head_commit: "0000000" }));
  const wrongHead = resume();
  expect(wrongHead.stdout.toString()).toContain("the pr artifact must match");
}); // A cumulative integration case with many subprocesses; observed host load >26 exceeds 120 seconds.

test("cleanup closes an accepted controlled-failure worker after a crash", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-failed-cleanup-"));
  const handoffs = join(dir, "handoffs"); mkdirSync(handoffs);
  const receipt = join(dir, "receipt.json");
  writeFileSync(receipt, JSON.stringify({ task: "task_failed", terminal: "term_failed" }));
  writeFileSync(join(handoffs, "accepted-1-unit_verify.json"), JSON.stringify({ stage: "unit_verify", dispatch_receipt: receipt, accepted_at: new Date().toISOString() }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1 }));
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_failed","status":"failed"}]}}' ;;
  'terminal close') echo '{"ok":true,"result":{"closed":true}}' ;;
  *) exit 99 ;;
esac
`);
  chmodSync(fake, 0o755);
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "cleanup", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake } });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(existsSync(join(dir, "terminal-cleanup", "task_failed.json"))).toBe(true);
});

test("tell types the coordinator's urgent word into every worker at work, with Enter and no Esc", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-tell-"));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1 }));
  const sent = join(dir, "sent.log"), fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh\nif [ "$1 $2" = "terminal send" ]; then echo "$@" >> '${sent}'; echo '{"ok":true,"result":{}}'; exit 0; fi\nexit 99\n`);
  chmodSync(fake, 0o755);
  const tell = () => Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "tell", "--run-dir", dir, "--text", "stop editing the API"], { env: { ...process.env, ORCA_ADE_BIN: fake } });
  expect(tell().exitCode).not.toBe(0); // no worker at work: nobody would read it
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "implement", terminal: "term_main", phase: "dispatched" }));
  writeFileSync(join(dir, "parallel-implementation.json"), JSON.stringify({ plan_sha256: "p", baseline_dirty: {}, packages: {
    "TASK-01": { id: "TASK-01", phase: "dispatched", handoff: "h", task_file: "t", terminal: "term_pkg" },
    "TASK-02": { id: "TASK-02", phase: "completed", handoff: "h", task_file: "t", terminal: "term_done" } } }));
  const told = tell();
  expect(told.exitCode, told.stderr.toString()).toBe(0);
  const lines = readFileSync(sent, "utf8");
  expect(lines).toContain("--terminal term_main --text [coordinator, urgent] stop editing the API --enter");
  expect(lines).toContain("--terminal term_pkg");
  expect(lines).not.toContain("term_done");
  expect(lines).not.toMatch(/escape|--key/i);
});



test("a stuck Run's alert is queued by the coordinator's notify, once per distinct reason", () => {
  const root = mkdtempSync(join(tmpdir(), "workflow-runner-alert-")), dir = join(root, "run");
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "导出 CSV"]).exitCode).toBe(0);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_test", worktree: dir, poll_seconds: 1, mail_to: "owner@example.test", mail_delay_seconds: 0 }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "spec", handoff: join(dir, "handoff.json"), task_file: join(dir, "task.txt"), sent_at: new Date().toISOString(), phase: "dispatching" }));
  const alerts = () => existsSync(join(dir, "mail")) ? readdirSync(join(dir, "mail")).filter(name => name.startsWith("alert-") && name.endsWith(".json")) : [];
  const failed = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir]);
  expect(failed.exitCode).toBe(1);
  expect(alerts()).toHaveLength(0); // the runner reports the error to the coordinator and mails nothing
  const reason = failed.stderr.toString().trim().replace(/^workflow-runner: /, "");
  for (let i = 0; i < 2; i++) expect(Bun.spawnSync([process.execPath, runner, "notify", "--run-dir", dir, "--reason", reason]).exitCode).toBe(0);
  expect(alerts()).toHaveLength(1); // the same failure twice sends one email
  const request = JSON.parse(readFileSync(join(dir, "mail", alerts()[0]), "utf8"));
  expect(request).toMatchObject({ kind: "alert", stage: "spec", to: "owner@example.test", status: "pending_agent_send" });
  expect(request.send_after).toBeString(); // held like other mail, so a quick recovery can make it unnecessary
  const body = readFileSync(request.content_path, "utf8");
  expect(body).toContain("【工作流卡住了】");
  expect(body).toContain("需求：导出 CSV");
  expect(request.title).toBe("【工作流卡住了】｜导出 CSV"); // no Spec yet: the start of the request
  expect(body).toContain("dispatch outcome unknown");
  const claim = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-mail.ts"), "claim", "--run-dir", dir, "--request", join(dir, "mail", alerts()[0])]);
  expect(claim.exitCode, claim.stderr.toString()).toBe(0);

  // A Run that ends blocked also raises an alert.
  const state = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
  state.stage = "blocked"; state.history.push({ at: new Date().toISOString(), from: "test_acceptance", outcome: "external_block", to: "blocked" });
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify(state));
  rmSync(join(dir, "runner-pending.json"));
  const paused = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir]);
  expect(paused.stdout.toString()).toContain('"notify":');
  expect(alerts()).toHaveLength(1);
  expect(Bun.spawnSync([process.execPath, runner, "notify", "--run-dir", dir]).exitCode).toBe(0);
  expect(alerts()).toHaveLength(2);

  // The Run moved on before the alert went out: it is no longer wanted and does not keep the mail watcher alive.
  const blocked = JSON.parse(readFileSync(join(dir, "mail", alerts().find(name => name !== alerts()[0])!), "utf8"));
  expect(hasOutstandingMail(root)).toBe(true);
  state.stage = "spec"; state.history.push({ at: new Date().toISOString(), from: "blocked", outcome: "manual_retry", to: "spec" });
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify(state));
  expect(blocked.kind).toBe("alert");
  const firstPath = join(dir, "mail", alerts()[0]); // claimed earlier in this test; finish its send
  writeFileSync(firstPath, JSON.stringify({ ...JSON.parse(readFileSync(firstPath, "utf8")), status: "sent" }));
  expect(hasOutstandingMail(root)).toBe(false);
});

test("an alert without a mail recipient leaves a durable unavailable fault", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-alert-no-mail-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "fixture"]).exitCode).toBe(0);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_test", worktree: dir, poll_seconds: 1 }));
  const result = Bun.spawnSync([process.execPath, runner, "alert", "--run-dir", dir, "--reason", "fixture alert"]);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const failures = readdirSync(join(dir, "alert-failures")).filter(name => name.endsWith(".json"));
  expect(failures).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(dir, "alert-failures", failures[0]), "utf8"))).toMatchObject({ reason: "fixture alert", status: "unavailable_no_mail" });
});

test("Cargo worker evidence preserves original raw summaries and rejects failed checks", () => {
  for (const fail of [false, true]) {
    const f = legacyUnitFixture();
    const raw = fail ? "test result: FAILED. 2 passed; 1 failed; 0 ignored\n" : "test result: ok. 3 passed; 0 failed; 0 ignored\ntest result: ok. 1 passed; 0 failed; 0 ignored\n";
    // Explicit fixture for a worker report; Cargo is not installed or executed by this test.
    const evidence = workerVerificationFixture(f.dir, f.repo, raw, { command: "cargo test -p fixture", tests_run: fail ? 3 : 4, exit_code: fail ? 101 : 0, failed_tests: fail ? 1 : 0 });
    f.handIn({ unit_results: evidence });
    const result = f.resume();
    if (fail) {
      expect(result.stdout.toString()+result.stderr.toString()).toContain("failures");
      expect(JSON.parse(readFileSync(f.statePath, "utf8")).stage).toBe("unit_verify");
    } else {
      expect(result.stdout.toString(), result.stderr.toString()).toContain('"next":"e2e_verify"');
      expect(readFileSync(join(f.dir, "worker-tests.log"), "utf8")).toBe(raw);
      expect(JSON.parse(readFileSync(evidence, "utf8")).tests_run).toBe(4);
      expect(JSON.parse(readFileSync(f.statePath, "utf8")).artifacts.unit_results.path).toBe(evidence);
    }
    expect(existsSync(f.marker)).toBe(false);
    expect(existsSync(join(f.dir, "verification", "unit-runner.json"))).toBe(false);
  }
});

test("a retained Maintainer stays on the same Sol session when the latest model cache changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-maintainer-model-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  expect(Bun.spawnSync(["git", "-C", repo, "init", "-q"]).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]).exitCode).toBe(0);
  const codexHome = join(dir, "codex"); mkdirSync(codexHome);
  writeFileSync(join(codexHome, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6.1-sol", priority: 1 }] }));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "request"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), stage: "report" }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
  writeFileSync(join(dir, "authors.json"), JSON.stringify({ Maintainer: { terminal: "term_maintainer", task: "task_pr", agent: "codex", model: "gpt-6-sol", dispatch_receipt: protectedReceipt(dir,"maintainer-receipt.json","term_maintainer","task_pr","codex",repo) } }));
  const calls = join(dir, "calls.txt"), fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
case "$1 $2" in
  'terminal rename') echo '{"ok":true,"result":{}}' ;;
  'terminal wait') echo '{"ok":true,"result":{"wait":{"satisfied":true,"status":"running"}}}' ;;
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_new","run_id":"run_test","created_by_terminal_handle":"term_coordinator","status":"blocked"}]}}' ;;
  'terminal show') echo '{"ok":true,"result":{"terminal":{"handle":"term_maintainer","connected":true,"writable":true,"agentIdentity":"codex","worktreePath":"${repo}","ptyId":"pty","incarnationId":"launch1"}}}' ;;
  'orchestration task-create') echo '{"ok":true,"result":{"task":{"id":"task_new"}}}' ;;
  'orchestration dispatch') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_new"},"preamble":"preamble"}}' ;;
  'terminal send') echo '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted","turn_started"],"requestId":"req"}}}}' ;;
  'orchestration dispatch-show') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_new","run_id":"run_test","task_id":"task_new","creator_handle":"term_coordinator","assignee_handle":"term_maintainer"}}}' ;;
  'terminal close') echo '{"ok":true,"result":{"closed":1}}' ;;
  *) exit 99 ;;
esac
`);
  chmodSync(fake, 0o755);
  Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake, CODEX_HOME: codexHome } });
  const log = readFileSync(calls, "utf8");
  expect(log).toContain("orchestration dispatch --task task_new --to term_maintainer");
  expect(log).not.toContain("terminal close");
  expect(log).not.toContain("terminal create");
  expect(JSON.parse(readFileSync(join(dir, "runner-pending.json"), "utf8")).model).toBe("gpt-6-sol");
});

test("PM and DR sessions stay available across planning reviews and later revisions", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-author-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  const git = (...args: string[]) => { const r = Bun.spawnSync(["git", "-C", repo, ...args]); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
  git("init", "-q"); git("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base");
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "request"]).exitCode).toBe(0);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
  const calls = join(dir, "calls.txt"), fake = join(dir, "fake-orca");
  // task_author and task_review finish; any newly created Task is reported blocked so the runner stops.
  writeFileSync(fake, `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
case "$1 $2" in
  'terminal rename') echo '{"ok":true,"result":{}}' ;;
  'terminal wait') echo '{"ok":true,"result":{"wait":{"satisfied":true,"status":"running"}}}' ;;
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_author","status":"completed","result":"{\\\\"outcome\\\\":\\\\"succeeded\\\\",\\\\"reportedBy\\\\":\\\\"term_author\\\\"}"},{"id":"task_review","status":"completed","result":"{\\\\"outcome\\\\":\\\\"succeeded\\\\",\\\\"reportedBy\\\\":\\\\"term_reviewer\\\\"}"},{"id":"task_new","run_id":"run_test","created_by_terminal_handle":"term_coordinator","status":"blocked"}]}}' ;;
  'terminal close') echo '{"ok":true,"result":{"close":{"ptyKilled":true}}}' ;;
  'terminal show') if [ "$4" = "term_stale" ]; then echo '{"ok":true,"result":{"terminal":{"handle":"term_stale","connected":false}}}'; else if [ "$4" = "term_reviewer" ]; then worker_agent=codex; else worker_agent=claude; fi; echo "{\\"ok\\":true,\\"result\\":{\\"terminal\\":{\\"handle\\":\\"$4\\",\\"connected\\":true,\\"writable\\":true,\\"agentIdentity\\":\\"$worker_agent\\",\\"worktreePath\\":\\"${repo}\\",\\"ptyId\\":\\"pty\\",\\"incarnationId\\":\\"launch1\\"}}}"; fi ;;
  'orchestration task-create') echo '{"ok":true,"result":{"task":{"id":"task_new"}}}' ;;
  'orchestration dispatch') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_new"},"preamble":"preamble"}}' ;;
  'terminal send') echo '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted","turn_started"],"requestId":"req"}}}}' ;;
  'orchestration dispatch-show') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_new","run_id":"run_test","task_id":"task_new","creator_handle":"term_coordinator","assignee_handle":"term_author"}}}' ;;
  *) exit 99 ;;
esac
`);
  chmodSync(fake, 0o755);
  const env = { ...process.env, ORCA_ADE_BIN: fake, ORCA_DISPATCH_RECEIPT_DIR: join(dir, "receipts") };
  const resume = () => Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env });
  const log = () => existsSync(calls) ? readFileSync(calls, "utf8") : "";
  const statePath = join(dir, "workflow-state.json");

  // 1. The Spec is accepted, but its author is kept.
  const spec = join(repo, "spec.md"); writeFileSync(spec, "# 迭代 Spec：示例\n"); // the Spec lives in the worktree
  const specHandoff = join(dir, "spec-handoff.json");
  writeFileSync(specHandoff, JSON.stringify({ stage: "spec", outcome: "done", artifacts: { spec } }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "spec", handoff: specHandoff, dispatch_receipt: protectedReceipt(dir,"r1.json","term_author","task_author","claude",repo),
    task: "task_author", terminal: "term_author", phase: "dispatched", sent_at: new Date().toISOString() }));
  expect(resume().stdout.toString()).toContain('"event":"accepted","stage":"spec"');
  expect(log()).not.toContain("terminal close --terminal term_author");
  expect(JSON.parse(readFileSync(join(dir, "authors.json"), "utf8")).PM.terminal).toBe("term_author");

  // 2. The review asks for changes: the rewrite is dispatched to the same author terminal.
  const state = JSON.parse(readFileSync(statePath, "utf8")); state.stage = "spec"; writeFileSync(statePath, JSON.stringify(state));
  rmSync(join(dir, "runner-pending.json"), { force: true }); writeFileSync(calls, "");
  resume();
  expect(log()).toContain("orchestration dispatch --task task_new --to term_author");
  expect(log()).not.toContain("terminal create");

  // 3. A passing Spec review keeps the author: it writes the Plan next.
  const state2 = JSON.parse(readFileSync(statePath, "utf8")); state2.stage = "spec_review"; writeFileSync(statePath, JSON.stringify(state2));
  const review = join(dir, "review.md"); writeFileSync(review, "pass\n");
  const reviewHandoff = join(dir, "review-handoff.json");
  writeFileSync(reviewHandoff, JSON.stringify({ stage: "spec_review", outcome: "pass", artifacts: { spec_review: review } }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "spec_review", handoff: reviewHandoff, dispatch_receipt: protectedReceipt(dir,"r2.json","term_reviewer","task_review","codex",repo),
    task: "task_review", terminal: "term_reviewer", model: "gpt-6-astra", agent: "codex", phase: "dispatched", review_git_fingerprint: dirtyFingerprints(repo), review_head: git("rev-parse", "HEAD"), sent_at: new Date().toISOString() }));
  writeFileSync(calls, "");
  resume();
  expect(log()).not.toContain("terminal close --terminal term_author");
  expect(log()).not.toContain("terminal close --terminal term_reviewer --tab");
  expect(JSON.parse(readFileSync(join(dir, "authors.json"), "utf8")).PM.terminal).toBe("term_author");
  expect(JSON.parse(readFileSync(join(dir, "authors.json"), "utf8")).DR.terminal).toBe("term_reviewer");
  // 4. A passing Plan review still keeps both sessions for later change and documentation work.
  const plan = join(dir, "plan.md"); writeFileSync(plan, "the plan\n");
  const state3 = JSON.parse(readFileSync(statePath, "utf8")); state3.stage = "plan_review";
  state3.artifacts.plan = { path: plan, sha256: createHash("sha256").update(readFileSync(plan)).digest("hex") }; writeFileSync(statePath, JSON.stringify(state3));
  rmSync(join(dir, "runner-pending.json"), { force: true }); writeFileSync(calls, "");
  resume();
  expect(log()).toContain("orchestration dispatch --task task_new --to term_reviewer");
  expect(log()).not.toContain("terminal create");
  // An additional required reviewer must start a different session.
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1,
    review_agents: { plan_review: 2 }, review_models: { plan_review: ["gpt-6-astra", "gpt-6-sol"] } }));
  writeFileSync(statePath, JSON.stringify({ ...state3, reviews: { plan_review: [{ reviewer: "term_reviewer" }] } }));
  rmSync(join(dir, "runner-pending.json"), { force: true }); writeFileSync(calls, "");
  resume();
  expect(log()).toContain("terminal create");
  expect(log()).not.toContain("orchestration dispatch --task task_new --to term_reviewer");
  expect(log()).not.toContain("terminal close --terminal term_reviewer");
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
  writeFileSync(statePath, JSON.stringify(state3));
  const planReview = join(dir, "plan-review.md"); writeFileSync(planReview, "pass\n");
  const planHandoff = join(dir, "plan-review-handoff.json");
  writeFileSync(planHandoff, JSON.stringify({ stage: "plan_review", outcome: "pass", artifacts: { plan_review: planReview } }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "plan_review", handoff: planHandoff, dispatch_receipt: protectedReceipt(dir,"r3.json","term_reviewer","task_review","codex",repo),
    task: "task_review", terminal: "term_reviewer", model: "gpt-6-astra", agent: "codex", phase: "dispatched", review_git_fingerprint: dirtyFingerprints(repo), review_head: git("rev-parse", "HEAD"), sent_at: new Date().toISOString() }));
  writeFileSync(calls, "");
  const planned = resume();
  expect(log(), planned.stderr.toString()).not.toContain("terminal close --terminal term_author --tab");
  expect(JSON.parse(readFileSync(join(dir, "authors.json"), "utf8")).PM.terminal).toBe("term_author");
  expect(JSON.parse(readFileSync(join(dir, "authors.json"), "utf8")).DR.terminal).toBe("term_reviewer");
  // A retained reviewer whose next hand-in is sent back must not leave a closed DR entry behind.
  const invalid = join(dir, "invalid-plan-review.json");
  writeFileSync(invalid, JSON.stringify({ stage: "plan_review", outcome: "pass", artifacts: {} }));
  writeFileSync(statePath, JSON.stringify({ ...state3, reviews: {} }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "plan_review", handoff: invalid, dispatch_receipt: protectedReceipt(dir,"r4.json","term_reviewer","task_review","codex",repo),
    task: "task_review", terminal: "term_reviewer", model: "gpt-6-astra", agent: "codex", phase: "dispatched", review_git_fingerprint: dirtyFingerprints(repo), review_head: git("rev-parse", "HEAD"), sent_at: new Date().toISOString() }));
  writeFileSync(calls, "");
  expect(resume().stdout.toString()).toContain('"event":"handoff_sent_back"');
  expect(log()).toContain("terminal close --terminal term_reviewer --json");
  expect(JSON.parse(readFileSync(join(dir, "authors.json"), "utf8")).DR).toBeUndefined();
  // An old DR session disconnected before the next review: the new reviewer becomes the retained DR.
  writeFileSync(join(dir, "authors.json"), JSON.stringify({ PM: { terminal: "term_author", task: "task_author", agent: "claude", model: "fable", dispatch_receipt: protectedReceipt(dir,"author-restored.json","term_author","task_author","claude",repo) },
    DR: { terminal: "term_stale", task: "task_old_review", agent: "codex", model: "gpt-6-astra" } }));
  writeFileSync(statePath, JSON.stringify({ ...state3, reviews: {} }));
  const replacement = join(dir, "replacement-review-handoff.json");
  writeFileSync(replacement, JSON.stringify({ stage: "plan_review", outcome: "pass", artifacts: { plan_review: planReview } }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "plan_review", handoff: replacement, dispatch_receipt: protectedReceipt(dir,"r5.json","term_reviewer","task_review","codex",repo),
    task: "task_review", terminal: "term_reviewer", model: "gpt-6-astra", agent: "codex", phase: "dispatched", review_git_fingerprint: dirtyFingerprints(repo), review_head: git("rev-parse", "HEAD"), sent_at: new Date().toISOString() }));
  writeFileSync(calls, "");
  expect(resume().stdout.toString()).toContain('"event":"accepted","stage":"plan_review"');
  expect(JSON.parse(readFileSync(join(dir, "authors.json"), "utf8")).DR.terminal).toBe("term_reviewer");
});

test("code review stops for the user at its round limit, and a raised limit lets it go on", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-review-limit-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "request"]).exitCode).toBe(0);
  const state = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
  state.stage = "code_review"; state.repo_path = dir;
  state.history = Array.from({ length: 20 }, () => ({ from: "code_review", outcome: "high_severity", to: "review_fix" }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1 }));
  const env = { ...process.env, ORCA_ADE_BIN: "/bin/false", HOME: dir, CLAUDE_CONFIG_DIR: join(dir, "claude-config"), CODEX_HOME: join(dir, "codex-home") };
  const stopped = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env });
  expect(stopped.exitCode, stopped.stderr.toString()).toBe(0);
  expect(JSON.parse(stopped.stdout.toString().trim().split("\n").at(-1)!)).toMatchObject({ event: "review_limit_reached", stage: "code_review", rounds: 20, limit: 20 });
  // The user allows more rounds: the runner goes on to dispatch the next review (here it then fails on the missing review skill).
  const raised = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir, "--review-limit", "code_review=30"], { env });
  expect(raised.stdout.toString()).not.toContain("review_limit_reached");
  expect(raised.stderr.toString()).toContain("cross-model-review skill missing");
  expect(JSON.parse(readFileSync(join(dir, "runner.json"), "utf8")).review_limits).toEqual({ code_review: 30 });
  // A shared skill directory that still uses the skill's former name is accepted.
  const legacy = join(dir, ".shared-agent-skills", "claude", "code-review-double"); mkdirSync(legacy, { recursive: true }); writeFileSync(join(legacy, "SKILL.md"), "# review\n");
  const legacyFound = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env });
  expect(legacyFound.stderr.toString()).not.toContain("cross-model-review skill missing");
  rmSync(legacy, { recursive: true, force: true });
  // The review skill installed in the agent's own skill directory (as install.sh does) is found.
  const installed = join(dir, "claude-config", "skills", "cross-model-review"); mkdirSync(installed, { recursive: true }); writeFileSync(join(installed, "SKILL.md"), "# review\n");
  const found = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env });
  expect(found.stderr.toString()).not.toContain("cross-model-review skill missing");
});

test("at the docs review limit the author fixes the findings while the coordinator decides the next review", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-final-fix-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "request"]).exitCode).toBe(0);
  const state = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
  state.stage = "docs_update"; state.repo_path = dir;
  state.history = Array.from({ length: 5 }, () => ({ from: "docs_review", outcome: "revise", to: "docs_update" }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1 }));
  Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: "/bin/false", ORCA_DISPATCH_RECEIPT_DIR: join(dir, "receipts") } });
  const [taskFile] = readdirSync(join(dir, "tasks")); // written before any Orca call
  const task = readFileSync(join(dir, "tasks", taskFile), "utf8");
  expect(task).toContain("docs_review has reached its limit of review rounds");
  expect(task).toContain("Fix the critical, high and medium findings");
  expect(task).toContain("coordinator decides whether to request another review or ask the user to authorize skipping it");
});

test("past the Plan review limit the last revision waits for a fresh review or user skip authorization", () => {
  for (const [answer, stops] of [['{"resolved":false,"open":"F-01 missing REQ-2"}', true], ['{"resolved":true}', false]] as const) {
    const dir = mkdtempSync(join(tmpdir(), "workflow-runner-limit-check-"));
    const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
    expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "request"]).exitCode).toBe(0);
    const state = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
    writeFileSync(join(dir, "plan.md"), "plan v4\n"); writeFileSync(join(dir, "review.md"), "F-01 high: REQ-2 has no task\n");
    state.stage = "plan_review"; state.repo_path = dir;
    state.history = Array.from({ length: 3 }, () => ({ from: "plan_review", outcome: "revise", to: "plan" }));
    state.artifacts.plan = { path: join(dir, "plan.md"), sha256: createHash("sha256").update("plan v4\n").digest("hex") };
    // As in a real Run: the controller dropped the review's artifact when the revision came in; the last report
    // survives only in the archived hand-in of the review stage.
    mkdirSync(join(dir, "handoffs"), { recursive: true });
    writeFileSync(join(dir, "handoffs", "accepted-1-plan_review.json"), JSON.stringify({ stage: "plan_review", outcome: "revise", artifacts: { plan_review: join(dir, "review.md") } }));
    writeFileSync(join(dir, "workflow-state.json"), JSON.stringify(state));
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1 }));
    writeFileSync(join(dir, "authors.json"), JSON.stringify({ PM: { terminal: "term_spec_plan", task: "task_plan" } }));
    const r = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: "/bin/false", ORCA_DISPATCH_RECEIPT_DIR: join(dir, "receipts"), ORCA_WORKFLOW_JUDGE_ANSWER: answer } });
    const out = r.stdout.toString();
    expect(out).toContain('"event":"review_limit_reached"');
    expect(JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8")).stage).toBe("plan_review");
    expect(JSON.parse(readFileSync(join(dir, "authors.json"), "utf8")).PM).toBeDefined();
  }
});

test("the Plan review checks only what later stages cannot catch cheaply, for at most 3 rounds", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-plan-review-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "request"]).exitCode).toBe(0);
  const state = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
  expect(Bun.YAML.parse(readFileSync(state.workflow_path, "utf8")).defaults.review_limits.plan_review).toBe(3);
  writeFileSync(join(dir, "plan.md"), "plan\n");
  state.stage = "plan_review"; state.repo_path = dir;
  state.artifacts.plan = { path: join(dir, "plan.md"), sha256: createHash("sha256").update("plan\n").digest("hex") };
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1 }));
  Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: "/bin/false", ORCA_DISPATCH_RECEIPT_DIR: join(dir, "receipts") } });
  const [taskFile] = readdirSync(join(dir, "tasks"));
  const task = readFileSync(join(dir, "tasks", taskFile), "utf8");
  for (const check of ["every REQ and AC", "required work is missing", "design error", "file ownership"]) expect(task).toContain(check);
  expect(task).toContain("Do not send the Plan back over how tests are run");
});

test("in a container without user namespaces the code reviewer runs Codex with its sandbox off", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-codex-sandbox-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "request"]).exitCode).toBe(0);
  const home = join(dir, "home");
  // The code review worker is Codex per workflow.yaml; its own copy of the review skill is used.
  for (const agent of ["claude", "codex"]) {
    mkdirSync(join(home, ".shared-agent-skills", agent, "cross-model-review"), { recursive: true });
    writeFileSync(join(home, ".shared-agent-skills", agent, "cross-model-review", "SKILL.md"), "review\n");
  }
  const state = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
  state.stage = "code_review"; state.repo_path = dir;
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1, container_sandbox_fallback: true }));
  Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, HOME: home, ORCA_ADE_BIN: "/bin/false", ORCA_DISPATCH_RECEIPT_DIR: join(dir, "receipts") } });
  const [taskFile] = readdirSync(join(dir, "tasks"));
  const task = readFileSync(join(dir, "tasks", taskFile), "utf8");
  // A Claude worker's review skill runs Codex from the command line; it has no Codex subagent to be told about.
  expect(task).toContain(`The Codex command-line review the skill runs needs -c 'sandbox_mode="danger-full-access"'`);
  expect(task).toContain("The skill's one Codex command-line review is the Codex review; do not start a second one.");
  // Its own sub-agents default to a lighter model, so the Claude review names the reviewer's model.
  expect(task).toContain("Start the skill's Claude review with the Agent tool's model setting set to opus");
  // No tests between review rounds: the checks the repairs affect run once, after the review is clean.
  expect(task).toContain("Do not run full suites between repair review rounds, and have the reviewers run none");
  expect(task).toContain("Once the review is clean, run the checks the repairs affect, once, on the final code");
  expect(task).not.toContain("run the affected regression and tests, then");
  expect(task).not.toContain("Codex subagent");
});

test("a requirement change waits for the worker in flight, then a worker writes up every change point on copies of the Spec and Plan", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-change-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "锁定就送翻译"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  const spec = join(dir, "spec.md"), plan = join(dir, "plan.md");
  writeFileSync(spec, "REQ-1 句号是切点\n"); writeFileSync(plan, "T1\n");
  const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "code_review"; state.repo_path = dir;
  state.artifacts = { spec: { path: spec, sha256: digest(spec) }, plan: { path: plan, sha256: digest(plan) }, approval: { path: join(dir, "a.json"), sha256: "x" } };
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1 }));
  expect(Bun.spawnSync([process.execPath, ctl, "change", "--run-dir", dir, "--text", "算逗号，分号。顿号不算", "--actor", "owner", "--channel", "conversation"]).exitCode).toBe(0);
  const env = { ...process.env, ORCA_ADE_BIN: "/bin/false", ORCA_DISPATCH_RECEIPT_DIR: join(dir, "receipts") };
  // Parallel work packages are still running: the change waits for them too.
  writeFileSync(join(dir, "parallel-implementation.json"), JSON.stringify({ plan_sha256: "x", packages: { a: { phase: "dispatched" } }, baseline_dirty: {} }));
  Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env });
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("code_review");
  rmSync(join(dir, "parallel-implementation.json"));
  // A reviewer is still working: the change waits.
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "code_review", handoff: join(dir, "h.json"), sent_at: new Date().toISOString(), phase: "dispatching" }));
  Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env });
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("code_review");
  // Once it has handed in, the change is written up; the accepted Spec is not touched.
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ accepted: true }));
  Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...env, HOME: dir } });
  const after = JSON.parse(readFileSync(statePath, "utf8"));
  expect(after.stage).toBe("change_proposal");
  const taskFile = readdirSync(join(dir, "tasks")).find(name => name.endsWith("-change_proposal.txt"))!;
  const task = readFileSync(join(dir, "tasks", taskFile), "utf8");
  expect(task).toContain("算逗号，分号。顿号不算");
  expect(task).toContain(after.change_request.spec);
  expect(task).toContain("change-proposal.md");
  expect(task).toContain("Do not edit the accepted Spec or Plan");
});

test("the change confirmation carries the whole change proposal and the three choices", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-change-approval-"));
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const proposal = join(dir, "proposal.md"), draftSpec = join(dir, "spec.md"), draftPlan = join(dir, "plan.md");
  writeFileSync(proposal, "## 给用户的摘要\n\n逗号和分号也算切点。\n\n## 对代码的影响\n\n只改切点判断。\n");
  writeFileSync(draftSpec, "spec v2\n"); writeFileSync(draftPlan, "plan v2\n");
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_test", worktree: dir, poll_seconds: 1, mail_to: "owner@example.test", mail_delay_seconds: 60 }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "锁定就送翻译", stage: "change_approval",
    artifacts: { change_proposal: { path: proposal, sha256: createHash("sha256").update(readFileSync(proposal)).digest("hex") } },
    change_request: { round: 2, from: "code_review", dir, spec: draftSpec, plan: draftPlan, spec_sha256: createHash("sha256").update("spec v2\n").digest("hex"), plan_sha256: createHash("sha256").update("plan v2\n").digest("hex") },
    changes: [{ text: "上一轮被拒的改动", applied_at: "2026-09-29T00:00:00Z", round: 1, decision: "change_rejected" }, { text: "算逗号，分号。顿号不算", applied_at: "2026-09-30T00:00:00Z", round: 2 }] }));
  expect(Bun.spawnSync([process.execPath, runner, "notify", "--run-dir", dir]).exitCode).toBe(0);
  const [name] = readdirSync(join(dir, "mail")).filter(x => x.endsWith(".json"));
  const request = JSON.parse(readFileSync(join(dir, "mail", name), "utf8"));
  expect(request.title).toBe("【需要你决定】是否做这次需求变更｜锁定就送翻译");
  expect(Object.keys(request.subject)).toEqual(["change_proposal", "spec_draft", "plan_draft"]);
  const body = readFileSync(request.content_path, "utf8");
  for (const text of ["算逗号，分号。顿号不算", "只改切点判断。", "同意，直接开发", "同意，但先重新审查", "不改"]) expect(body).toContain(text);
  expect(body).not.toContain("上一轮被拒的改动");
});

test("after a restart the Run takes a new coordinator terminal only once Orca has the Run bound to it", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-new-coordinator-"));
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_old", worktree: dir, poll_seconds: 1 }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "r", stage: "complete", artifacts: {} }));
  const bound = join(dir, "bound");
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
  'terminal show') echo '{"ok":true,"result":{"terminal":{"worktreePath":"${dir}"}}}' ;;
  'orchestration run-show') echo "{\\"ok\\":true,\\"result\\":{\\"run\\":{\\"id\\":\\"run_test\\",\\"coordinator_handle\\":\\"$(cat '${bound}')\\"}}}" ;;
  *) exit 99 ;;
esac
`);
  chmodSync(fake, 0o755);
  const resume = () => Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir, "--coordinator", "term_new"], { env: { ...process.env, ORCA_ADE_BIN: fake } });
  writeFileSync(bound, "term_old");
  const refused = resume();
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr.toString()).toContain("run-use --id run_test --from term_new");
  expect(JSON.parse(readFileSync(join(dir, "runner.json"), "utf8")).coordinator).toBe("term_old");
  writeFileSync(bound, "term_new");
  const moved = resume();
  expect(moved.exitCode, moved.stderr.toString()).toBe(0);
  expect(moved.stdout.toString()).toContain('"event":"coordinator_changed"');
  expect(JSON.parse(readFileSync(join(dir, "runner.json"), "utf8")).coordinator).toBe("term_new");
});

test("implementation notes updated by a fix are recorded again instead of stopping the Run", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-notes-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json"), notes = join(dir, "implementation.md");
  writeFileSync(notes, "notes v1\n");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "docs_update"; state.repo_path = dir;
  state.artifacts.implementation = { path: notes, sha256: createHash("sha256").update("notes v1\n").digest("hex"), recorded_at: "t" };
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: dir, poll_seconds: 1 }));
  writeFileSync(notes, "notes v2, updated by review_fix\n");
  const result = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: "/bin/false", HOME: dir } });
  expect(result.stdout.toString()).toContain('"event":"implementation_notes_updated"');
  expect(JSON.parse(readFileSync(statePath, "utf8")).artifacts.implementation.sha256).toBe(createHash("sha256").update("notes v2, updated by review_fix\n").digest("hex"));
});

test("the delivery report can be redone while waiting for merge approval, unless the user already answered", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-redo-report-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json"), report = join(dir, "report.md");
  writeFileSync(report, "old report\n");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "merge_approval"; state.repo_path = dir;
  state.artifacts.delivery = { path: report, sha256: createHash("sha256").update("old report\n").digest("hex"), recorded_at: "t" };
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: dir, poll_seconds: 1 }));
  mkdirSync(join(dir, "mail"));
  const merge = join(dir, "mail", "approval-merge_approval-abc.json");
  writeFileSync(merge, JSON.stringify({ kind: "approval", status: "sent", reply: { body: "同意" } }));
  const env = { ...process.env, ORCA_ADE_BIN: "/bin/false", HOME: dir };
  const refused = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir, "--redo-report"], { env });
  expect(refused.stderr.toString()).toContain("already replied");
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("merge_approval");
  writeFileSync(merge, JSON.stringify({ kind: "approval", status: "sent" }));
  const redone = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir, "--redo-report"], { env });
  expect(redone.stdout.toString()).toContain('"event":"report_redone"');
  const after = JSON.parse(readFileSync(statePath, "utf8"));
  expect(after.stage).toBe("report");
  expect(after.artifacts.delivery).toBeUndefined();
  expect(readdirSync(join(dir, "mail"))[0]).toStartWith("approval-merge_approval-abc.json.superseded-redo-");
});

test("a coordinator question asked during merge approval is bound to the PR and sent as a reply in the merge mail thread", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-ask-approval-"));
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const pr = join(dir, "pr.json"); writeFileSync(pr, JSON.stringify({ url: "https://github.com/example/repo/pull/61", head_commit: "88f3f2a" }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: dir, poll_seconds: 1, mail_to: "owner@example.test" }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "r", stage: "merge_approval", artifacts: { pr: { path: pr, sha256: "pr-v1" } } }));
  // The merge mail went out and the user replied with a question about the scope.
  expect(Bun.spawnSync([process.execPath, runner, "notify", "--run-dir", dir], { env: { ...process.env, HOME: dir } }).exitCode).toBe(0);
  const [mergeName] = readdirSync(join(dir, "mail")).filter(x => x.startsWith("approval-merge_approval-") && x.endsWith(".json"));
  const mergePath = join(dir, "mail", mergeName);
  writeFileSync(mergePath, JSON.stringify({ ...JSON.parse(readFileSync(mergePath, "utf8")), status: "sent", gmail_message_id: "m-sent", gmail_thread_id: "t-merge",
    reply: { message_id: "m-user", thread_id: "t-merge", body: "范围是不是过大？" } }));
  const asked = Bun.spawnSync([process.execPath, runner, "ask-user", "--run-dir", dir, "--text", "范围要不要收窄？D 按现状合入"], { env: { ...process.env, HOME: dir } });
  expect(asked.exitCode, asked.stderr.toString()).toBe(0);
  const [name] = readdirSync(join(dir, "mail")).filter(x => x.startsWith("coordinator_question-") && x.endsWith(".json"));
  expect(JSON.parse(readFileSync(join(dir, "mail", name), "utf8"))).toMatchObject({ kind: "coordinator_question", approval_stage: "merge_approval",
    approval_subject: { pr: "pr-v1", pr_url: "https://github.com/example/repo/pull/61", head_commit: "88f3f2a" },
    in_reply_to: { message_id: "m-user", thread_id: "t-merge" } });
});

test("before each R&D round the latest remote main is merged in; a clash goes back to the author", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-main-sync-"));
  const sh = (cwd: string, ...argv: string[]) => { const r = Bun.spawnSync(argv, { cwd }); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
  const origin = join(dir, "origin.git"), wt = join(dir, "wt"), other = join(dir, "other");
  sh(dir, "git", "init", "-q", "--bare", "-b", "main", origin);
  sh(dir, "git", "clone", "-q", origin, other);
  for (const repo of [other]) { sh(repo, "git", "config", "user.name", "T"); sh(repo, "git", "config", "user.email", "t@example.test"); }
  writeFileSync(join(other, "a.txt"), "a1\n"); writeFileSync(join(other, "b.txt"), "b1\n");
  sh(other, "git", "add", "."); sh(other, "git", "commit", "-qm", "base"); sh(other, "git", "push", "-q", "origin", "main");
  sh(dir, "git", "clone", "-q", origin, wt);
  sh(wt, "git", "config", "user.name", "T"); sh(wt, "git", "config", "user.email", "t@example.test");
  // The workflow's change, uncommitted as before create_pr.
  writeFileSync(join(wt, "a.txt"), "a1 changed by the feature\n"); writeFileSync(join(wt, "new.txt"), "new\n");
  // Main moves on in a file the change does not touch.
  writeFileSync(join(other, "b.txt"), "b2\n"); sh(other, "git", "commit", "-qam", "main moves"); sh(other, "git", "push", "-q", "origin", "main");

  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const run = join(dir, "run");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", run, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(run, "workflow-state.json"), plan = join(run, "plan.md");
  writeFileSync(plan, "plan\n");
  const setStage = () => {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    state.stage = "implement"; state.repo_path = wt;
    const planSha = createHash("sha256").update("plan\n").digest("hex");
    state.artifacts.plan = { path: plan, sha256: planSha };
    state.artifacts.spec = { path: plan, sha256: planSha };
    state.artifacts.approval = { path: plan, sha256: planSha, binds: { spec: planSha, plan: planSha } };
    state.history = [...(state.history ?? []), { at: new Date().toISOString(), from: "plan_review", outcome: "pass", to: "implement" }];
    writeFileSync(statePath, JSON.stringify(state));
  };
  setStage();
  const runnerTests = join(run, "runner-tests-executed");
  writeFileSync(join(run, "runner.json"), JSON.stringify({ run_dir: run, orca_run: "run_test", coordinator: "term_c", worktree: wt, poll_seconds: 1, unit_command: `touch '${runnerTests}'` }));
  const env = { ...process.env, ORCA_ADE_BIN: "/bin/false", HOME: dir };
  const first = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", run], { env });
  expect(first.stdout.toString()).toContain('"event":"main_sync","result":"synced"');
  expect(readFileSync(join(wt, "b.txt"), "utf8")).toBe("b2\n");
  expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("a1 changed by the feature\n");
  expect(existsSync(join(wt, "new.txt"))).toBe(true);
  expect(sh(wt, "git", "stash", "list")).toBe("");

  // Main now changes the same line as the feature: the Run goes back to the author with the clash.
  writeFileSync(join(other, "a.txt"), "a2 from main\n"); sh(other, "git", "commit", "-qam", "main edits a"); sh(other, "git", "push", "-q", "origin", "main");
  rmSync(join(run, "runner-pending.json"), { force: true });
  setStage();
  const second = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", run], { env });
  expect(second.stdout.toString()).toContain('"result":"conflict"');
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("implement");
  expect(JSON.parse(readFileSync(join(run, "main-sync.json"), "utf8")).files).toEqual(["a.txt"]);
  expect(readFileSync(join(wt, "a.txt"), "utf8")).toContain("<<<<<<<");
  const tasks = readdirSync(join(run, "tasks")).map(name => readFileSync(join(run, "tasks", name), "utf8"));
  expect(tasks.some(text => text.includes("unit_results") && text.includes("For changes affecting program behavior, complete affected module tests and required dependency/contract checks.") && text.includes("For documentation-only changes, follow the existing repository gates"))).toBe(true);
  expect(existsSync(runnerTests)).toBe(false);
});

test("an approved PR that fell behind main is synced, waits for CI and merges without asking again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-merge-sync-"));
  const sh = (cwd: string, ...argv: string[]) => { const r = Bun.spawnSync(argv, { cwd }); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
  const origin = join(dir, "origin.git"), wt = join(dir, "wt"), other = join(dir, "other");
  sh(dir, "git", "init", "-q", "--bare", "-b", "main", origin);
  sh(dir, "git", "clone", "-q", origin, other);
  sh(other, "git", "config", "user.name", "T"); sh(other, "git", "config", "user.email", "t@example.test");
  writeFileSync(join(other, "a.txt"), "a1\n"); writeFileSync(join(other, "b.txt"), "b1\n"); writeFileSync(join(other, "c.txt"), "c1\n");
  sh(other, "git", "add", "."); sh(other, "git", "commit", "-qm", "base"); sh(other, "git", "push", "-q", "origin", "main");
  sh(dir, "git", "clone", "-q", origin, wt);
  sh(wt, "git", "config", "user.name", "T"); sh(wt, "git", "config", "user.email", "t@example.test");
  sh(wt, "git", "checkout", "-qb", "feat"); writeFileSync(join(wt, "a.txt"), "a1 feature\n");
  sh(wt, "git", "commit", "-qam", "feature"); sh(wt, "git", "push", "-q", "-u", "origin", "feat");
  const approved = sh(wt, "git", "rev-parse", "HEAD");
  writeFileSync(join(other, "b.txt"), "b2\n"); sh(other, "git", "commit", "-qam", "main moves"); sh(other, "git", "push", "-q", "origin", "main");
  // The user's own uncommitted edit to a file the merge does not touch, and an untracked file: left as they are.
  writeFileSync(join(wt, "c.txt"), "c1 user edit\n"); writeFileSync(join(wt, "scratch.txt"), "notes\n");

  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const run = join(dir, "run");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", run, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(run, "workflow-state.json"), prPath = join(run, "pr.json");
  writeFileSync(prPath, JSON.stringify({ url: "https://github.com/example/repo/pull/61", head_commit: approved }));
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "merge_approval"; state.repo_path = wt;
  state.artifacts.pr = { path: prPath, sha256: createHash("sha256").update(readFileSync(prPath)).digest("hex") };
  writeFileSync(statePath, JSON.stringify(state));
  expect(Bun.spawnSync([process.execPath, ctl, "approve", "--run-dir", run, "--channel", "conversation", "--decision", "workflow_merge_approved",
    "--actor", "owner", "--source-text", "同意合入", "--source-time", "2026-10-02T08:00:00Z"]).exitCode).toBe(0);
  writeFileSync(join(run, "runner.json"), JSON.stringify({ run_dir: run, orca_run: "run_test", coordinator: "term_c", worktree: wt, poll_seconds: 1 }));
  // GitHub: behind until main is merged into the branch, then CI runs once and passes; merging is recorded.
  const merged = join(dir, "merged"), polls = join(dir, "polls");
  const gh = join(dir, "gh");
  writeFileSync(gh, `#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const a = process.argv.slice(2);
const head = Bun.spawnSync(["git", "--git-dir", ${JSON.stringify(origin)}, "rev-parse", "feat"]).stdout.toString().trim();
if (a[1] === "merge") { writeFileSync(${JSON.stringify(merged)}, a[a.indexOf("--match-head-commit") + 1]); process.exit(0); }
const n = existsSync(${JSON.stringify(polls)}) ? Number(readFileSync(${JSON.stringify(polls)}, "utf8")) : 0;
const synced = head !== ${JSON.stringify(approved)};
if (synced) writeFileSync(${JSON.stringify(polls)}, String(n + 1));
const done = existsSync(${JSON.stringify(merged)});
console.log(JSON.stringify({ url: "https://github.com/example/repo/pull/61", headRefOid: head, state: done ? "MERGED" : "OPEN",
  mergeStateStatus: synced ? (n === 0 ? "BLOCKED" : "CLEAN") : "BEHIND",
  statusCheckRollup: synced && n === 0 ? [{ status: "IN_PROGRESS" }] : [{ status: "COMPLETED", conclusion: "SUCCESS" }],
  mergeCommit: done ? { oid: "mergecommit" } : null }));
`);
  chmodSync(gh, 0o755);
  const bin = join(dir, "bin"); mkdirSync(bin); Bun.spawnSync(["ln", "-s", gh, join(bin, "gh")]);
  const result = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", run],
    { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ORCA_ADE_BIN: "/bin/false", HOME: dir }, timeout: 300_000 });
  const outText = result.stdout.toString();
  expect(outText, result.stderr.toString()).toContain('"result":"merge_synced"');
  expect(outText).toContain('"event":"merge_waiting"');
  expect(outText).toContain('"event":"merged"');
  const head = sh(wt, "git", "rev-parse", "HEAD");
  expect(readFileSync(merged, "utf8")).toBe(head);
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("complete");
  expect(JSON.parse(readFileSync(join(run, "delivery", "merge.json"), "utf8"))).toMatchObject({ head_commit: approved, merged_head: head });
  expect(Bun.spawnSync(["git", "-C", wt, "status", "--porcelain"]).stdout.toString()).toBe(" M c.txt\n?? scratch.txt\n");
  expect(readFileSync(join(wt, "c.txt"), "utf8")).toBe("c1 user edit\n");
}, 300_000);

test("main is not merged into an approved PR over the user's uncommitted edit to a file the merge changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-merge-dirty-"));
  const sh = (cwd: string, ...argv: string[]) => { const r = Bun.spawnSync(argv, { cwd }); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
  const origin = join(dir, "origin.git"), wt = join(dir, "wt"), other = join(dir, "other");
  sh(dir, "git", "init", "-q", "--bare", "-b", "main", origin);
  sh(dir, "git", "clone", "-q", origin, other);
  sh(other, "git", "config", "user.name", "T"); sh(other, "git", "config", "user.email", "t@example.test");
  writeFileSync(join(other, "a.txt"), "a1\n"); writeFileSync(join(other, "b.txt"), "b1\n");
  sh(other, "git", "add", "."); sh(other, "git", "commit", "-qm", "base"); sh(other, "git", "push", "-q", "origin", "main");
  sh(dir, "git", "clone", "-q", origin, wt);
  sh(wt, "git", "config", "user.name", "T"); sh(wt, "git", "config", "user.email", "t@example.test");
  sh(wt, "git", "checkout", "-qb", "feat"); writeFileSync(join(wt, "a.txt"), "a1 feature\n");
  sh(wt, "git", "commit", "-qam", "feature"); sh(wt, "git", "push", "-q", "-u", "origin", "feat");
  const approved = sh(wt, "git", "rev-parse", "HEAD");
  writeFileSync(join(other, "b.txt"), "b2\n"); sh(other, "git", "commit", "-qam", "main moves"); sh(other, "git", "push", "-q", "origin", "main");
  writeFileSync(join(wt, "b.txt"), "b1 user edit\n");
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const run = join(dir, "run");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", run, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(run, "workflow-state.json"), prPath = join(run, "pr.json");
  writeFileSync(prPath, JSON.stringify({ url: "https://github.com/example/repo/pull/62", head_commit: approved }));
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "merge_approval"; state.repo_path = wt;
  state.artifacts.pr = { path: prPath, sha256: createHash("sha256").update(readFileSync(prPath)).digest("hex") };
  writeFileSync(statePath, JSON.stringify(state));
  expect(Bun.spawnSync([process.execPath, ctl, "approve", "--run-dir", run, "--channel", "conversation", "--decision", "workflow_merge_approved",
    "--actor", "owner", "--source-text", "同意合入", "--source-time", "2026-10-02T08:00:00Z"]).exitCode).toBe(0);
  writeFileSync(join(run, "runner.json"), JSON.stringify({ run_dir: run, orca_run: "run_test", coordinator: "term_c", worktree: wt, poll_seconds: 1 }));
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho '${JSON.stringify({ url: "https://github.com/example/repo/pull/62", headRefOid: approved, state: "OPEN", mergeStateStatus: "BEHIND", statusCheckRollup: [], mergeCommit: null })}'\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const result = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", run], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, ORCA_ADE_BIN: "/bin/false", HOME: dir } });
  expect(result.stderr.toString()).toContain("uncommitted changes in b.txt");
  expect(sh(wt, "git", "rev-parse", "HEAD")).toBe(approved);
  expect(readFileSync(join(wt, "b.txt"), "utf8")).toBe("b1 user edit\n");
});

test("main sync keeps a new file that main also added, works without origin/HEAD and leaves the shared stash alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-main-sync-addadd-"));
  const sh = (cwd: string, ...argv: string[]) => { const r = Bun.spawnSync(argv, { cwd }); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
  const origin = join(dir, "origin.git"), wt = join(dir, "wt"), other = join(dir, "other");
  sh(dir, "git", "init", "-q", "--bare", "-b", "main", origin);
  sh(dir, "git", "clone", "-q", origin, other);
  sh(other, "git", "config", "user.name", "T"); sh(other, "git", "config", "user.email", "t@example.test");
  writeFileSync(join(other, "a.txt"), "a1\n"); writeFileSync(join(other, "d.txt"), "d1\n"); sh(other, "git", "add", "."); sh(other, "git", "commit", "-qm", "base"); sh(other, "git", "push", "-q", "origin", "main");
  sh(dir, "git", "clone", "-q", origin, wt);
  sh(wt, "git", "config", "user.name", "T"); sh(wt, "git", "config", "user.email", "t@example.test");
  sh(wt, "git", "remote", "set-head", "origin", "-d"); // no local origin/HEAD
  // Another worktree's stash entry must survive.
  writeFileSync(join(wt, "a.txt"), "someone else's work\n"); sh(wt, "git", "stash", "push", "-q", "-m", "other-run");
  const otherStash = sh(wt, "git", "rev-parse", "stash@{0}");
  // The feature adds new.txt; main adds new.txt too.
  // The feature also deletes d.txt, which main changes.
  writeFileSync(join(wt, "new.txt"), "feature version\n"); writeFileSync(join(wt, "a.txt"), "a1 feature\n"); rmSync(join(wt, "d.txt"));
  writeFileSync(join(other, "new.txt"), "main version\n"); writeFileSync(join(other, "d.txt"), "d2\n"); sh(other, "git", "add", "."); sh(other, "git", "commit", "-qm", "main adds new"); sh(other, "git", "push", "-q", "origin", "main");
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const run = join(dir, "run");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", run, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(run, "workflow-state.json"), plan = join(run, "plan.md");
  writeFileSync(plan, "plan\n");
  const planSha = createHash("sha256").update("plan\n").digest("hex");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "implement"; state.repo_path = wt;
  state.artifacts.plan = { path: plan, sha256: planSha }; state.artifacts.spec = { path: plan, sha256: planSha };
  state.artifacts.approval = { path: plan, sha256: planSha, binds: { spec: planSha, plan: planSha } };
  state.history = [{ at: new Date().toISOString(), from: "plan_review", outcome: "pass", to: "implement" }];
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(run, "runner.json"), JSON.stringify({ run_dir: run, orca_run: "run_test", coordinator: "term_c", worktree: wt, poll_seconds: 1 }));
  const result = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", run], { env: { ...process.env, ORCA_ADE_BIN: "/bin/false", HOME: dir } });
  expect(result.stdout.toString(), result.stderr.toString()).toContain('"result":"conflict"');
  const sync = JSON.parse(readFileSync(join(run, "main-sync.json"), "utf8"));
  expect(sync.files).toEqual(["d.txt", "new.txt"]);
  // d.txt has no markers; git's note, passed to the author, says main's version was left in the tree.
  expect(sync.notes.join("\n")).toMatch(/CONFLICT \(modify\/delete\): d\.txt/);
  const merged = readFileSync(join(wt, "new.txt"), "utf8");
  expect(merged).toContain("feature version"); expect(merged).toContain("main version"); expect(merged).toContain("<<<<<<<");
  expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("a1 feature\n");
  // The change before the sync is kept, and the other run's stash is untouched.
  expect(sh(wt, "git", "show", `${sync.change}:new.txt`)).toBe("feature version");
  expect(sh(wt, "git", "rev-parse", "stash@{0}")).toBe(otherStash);
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("implement");
});

test("before the approval mail has gone out, a coordinator question is not bound to the approval", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-ask-unsent-"));
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const pr = join(dir, "pr.json"); writeFileSync(pr, JSON.stringify({ url: "https://github.com/example/repo/pull/61", head_commit: "88f3f2a" }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: dir, poll_seconds: 1, mail_to: "owner@example.test" }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "r", stage: "merge_approval", artifacts: { pr: { path: pr, sha256: "pr-v1" } } }));
  expect(Bun.spawnSync([process.execPath, runner, "notify", "--run-dir", dir], { env: { ...process.env, HOME: dir } }).exitCode).toBe(0); // queued, not sent
  expect(Bun.spawnSync([process.execPath, runner, "ask-user", "--run-dir", dir, "--text", "合吗？"], { env: { ...process.env, HOME: dir } }).exitCode).toBe(0);
  const [name] = readdirSync(join(dir, "mail")).filter(x => x.startsWith("coordinator_question-") && x.endsWith(".json"));
  const question = JSON.parse(readFileSync(join(dir, "mail", name), "utf8"));
  expect(question.approval_stage).toBeUndefined();
  expect(question.in_reply_to).toBeUndefined();
});

test("a fixer that also lists the implementation notes is accepted; the extra artifact is left out", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-extra-artifact-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  for (const args of [["init", "-q"], ["config", "user.name", "T"], ["config", "user.email", "t@example.test"]]) Bun.spawnSync(["git", "-C", repo, ...args]);
  writeFileSync(join(repo, "app.txt"), "base\n"); Bun.spawnSync(["git", "-C", repo, "add", "."]); Bun.spawnSync(["git", "-C", repo, "commit", "-qm", "base"]);
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8")); state.stage = "review_fix";
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: repo, poll_seconds: 1 }));
  const notes = join(repo, "notes.md"); writeFileSync(notes, "notes\n");
  const handoff = join(dir, "fix-handoff.json");
  writeFileSync(handoff, JSON.stringify({ stage: "review_fix", outcome: "done", artifacts: { implementation: notes, unit_results: workerVerificationFixture(dir, repo) }, summary: "fixed" }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "review_fix", handoff, dispatch_receipt: join(dir, "receipt.json"),
    task: "task_fix", terminal: "term_fixer", phase: "dispatched", sent_at: new Date().toISOString() }));
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_fix","status":"completed","result":"{\\"outcome\\":\\"succeeded\\",\\"reportedBy\\":\\"term_fixer\\"}"}]}}'; exit 0; fi
if [ "$1 $2" = "terminal close" ]; then echo '{"ok":true,"result":{"closed":1}}'; exit 0; fi
exit 99
`);
  chmodSync(fakeOrca, 0o755);
  const result = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca, HOME: dir } });
  expect(result.stdout.toString(), result.stderr.toString()).toContain('"event":"ignored_artifacts","stage":"review_fix","keys":["implementation"]');
  expect(result.stdout.toString()).toContain('"event":"accepted","stage":"review_fix"');
  expect(JSON.parse(readFileSync(statePath, "utf8")).history.at(-1)).toMatchObject({ from: "review_fix", outcome: "done" });

  // A hand-in written as prose rather than JSON is read by the judging agent, not refused.
  writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), stage: "review_fix" }));
  writeFileSync(handoff, "Review fix finished: both findings fixed, unit tests green. Outcome: done.\n");
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "review_fix", handoff, dispatch_receipt: join(dir, "receipt.json"),
    task: "task_fix", terminal: "term_fixer", phase: "dispatched", sent_at: new Date().toISOString() }));
  const prose = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir],
    { env: { ...process.env, ORCA_ADE_BIN: fakeOrca, HOME: dir, ORCA_WORKFLOW_JUDGE_ANSWER: JSON.stringify({ outcome: "done", artifacts: { unit_results: workerVerificationFixture(dir, repo) }, summary: "fixed" }), ORCA_WORKFLOW_FAKE_ARGS_LOG: join(dir, "judge-args.log") } });
  expect(prose.stdout.toString(), prose.stderr.toString()).toContain('"event":"handoff_read_by_agent","stage":"review_fix","outcome":"done"');
  // Finding the outcome a hand-in already states is plain reading: the smaller model does it.
  expect(readFileSync(join(dir, "judge-args.log"), "utf8")).toContain('"--model","sonnet"');
  expect(prose.stdout.toString()).toContain('"event":"accepted","stage":"review_fix"');
});

test("a hand-in sent back too often stops for the coordinator, who can send the stage back with what to change", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-send-back-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  for (const args of [["init", "-q"], ["config", "user.name", "T"], ["config", "user.email", "t@example.test"]]) Bun.spawnSync(["git", "-C", repo, ...args]);
  writeFileSync(join(repo, "app.txt"), "base\n"); Bun.spawnSync(["git", "-C", repo, "add", "."]); Bun.spawnSync(["git", "-C", repo, "commit", "-qm", "base"]);
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), stage: "review_fix" }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: repo, poll_seconds: 1 }));
  const pending = () => writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "review_fix", handoff: join(dir, "missing-handoff.json"),
    dispatch_receipt: join(dir, "receipt.json"), task: "task_fix", terminal: "term_fixer", phase: "dispatched", sent_at: new Date().toISOString() }));
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_fix","status":"completed","result":"{\\"outcome\\":\\"succeeded\\",\\"reportedBy\\":\\"term_fixer\\"}"}]}}'; exit 0; fi
if [ "$1 $2" = "terminal show" ]; then echo '{"ok":true,"result":{"terminal":{"connected":false}}}'; exit 0; fi
exit 99
`);
  chmodSync(fakeOrca, 0o755);
  const resume = (...extra: string[]) => Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir, ...extra], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca, HOME: dir } });
  // Two earlier send-backs of this stage already happened; the third stops.
  const entered = JSON.parse(readFileSync(statePath, "utf8")).history?.length ?? 0;
  writeFileSync(join(dir, "send-backs.json"), JSON.stringify([
    { stage: "review_fix", reason: "from an earlier entry into this stage", by: "runner", entered: entered - 1, at: new Date().toISOString() },
    ...[1, 2].map(n => ({ stage: "review_fix", reason: `earlier ${n}`, by: "runner", entered, at: new Date().toISOString() }))]));
  pending();
  const stopped = resume();
  expect(stopped.exitCode).toBe(1);
  expect(stopped.stderr.toString()).toContain("review_fix was handed in 3 times without passing the runner's checks");
  expect(stopped.stderr.toString()).toContain("without writing the handoff file");
  // The coordinator sends it back with what to change; that does not count against the limit.
  const redo = resume("--redo-reason", "write the handoff file before reporting done");
  expect(redo.stdout.toString(), redo.stderr.toString()).toContain('"event":"handoff_sent_back","stage":"review_fix","task":"task_fix","by":"coordinator"');
  const [taskFile] = readdirSync(join(dir, "tasks"));
  expect(readFileSync(join(dir, "tasks", taskFile), "utf8")).toContain("write the handoff file before reporting done");
});

test("a worker turn Orca confirms only later is waited for, not reported", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-late-turn-"));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "request", stage: "spec", repo_path: dir, artifacts: {} }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1, worker_agent: "codex" }));
  const fake = join(dir, "fake-orca"), shows = join(dir, "dispatch-shows");
  // The first dispatch-show calls carry no heartbeat; from the third on the worker has heartbeated.
  writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
  'terminal show') echo '{"ok":true,"result":{"terminal":{"handle":"term_worker","connected":true,"writable":true,"agentIdentity":"codex","worktreePath":"${dir}","ptyId":"pty","incarnationId":"launch1"}}}' ;;
  'terminal rename') echo '{"ok":true,"result":{}}' ;;
  'terminal wait') echo '{"ok":true,"result":{"wait":{"satisfied":true,"status":"running"}}}' ;;
  'terminal create') echo '{"ok":true,"result":{"terminal":{"handle":"term_worker","ptyId":"pty","incarnationId":"launch1"}}}' ;;
  'terminal read') echo '{"ok":true,"result":{"terminal":{"tail":["Ask Codex to do anything"]}}}' ;;
  'orchestration task-create') echo '{"ok":true,"result":{"task":{"id":"task_original"}}}' ;;
  'orchestration dispatch') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_original","assignee_handle":"term_worker"},"preamble":"task prompt"}}' ;;
  'terminal send') echo '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted"],"requestId":"request_original"}}}}' ;;
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_original","run_id":"run_test","created_by_terminal_handle":"term_coordinator","status":"dispatched","dispatch_id":"ctx_original","assignee_handle":"term_worker"}]}}' ;;
  'orchestration dispatch-show') echo x >> '${shows}'; if [ "$(wc -l < '${shows}')" -ge 3 ]; then hb=',"last_heartbeat_at":"2026-10-02T00:00:00Z"'; fi
    echo '{"ok":true,"result":{"dispatch":{"id":"ctx_original","run_id":"run_test","task_id":"task_original","creator_handle":"term_coordinator","assignee_handle":"term_worker"'"$hb"'}}}' ;;
  *) exit 99 ;;
esac
`);
  chmodSync(fake, 0o755);
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_DISPATCH_RECEIPT_DIR: join(dir, "receipts") } });
  try {
    let pending: any;
    for (let i = 0; i < 600; i++) {
      await Bun.sleep(100);
      try { pending = JSON.parse(readFileSync(join(dir, "runner-pending.json"), "utf8")); } catch { continue; }
      if (pending.phase === "dispatched" || child.exitCode !== null) break;
    }
    expect(child.exitCode).toBeNull();
    expect(pending).toMatchObject({ phase: "dispatched", task: "task_original" });
  } finally { child.kill(); await child.exited; }
});

test("legacy worker verification rejects empty, failed, stale and modified evidence without running the configured command", () => {
  for (const kind of ["missing", "no tests", "failed", "stale", "modified raw", "missing raw"]) {
    const f = legacyUnitFixture();
    const evidence = workerVerificationFixture(f.dir, f.repo);
    const report = JSON.parse(readFileSync(evidence, "utf8"));
    if (kind === "no tests") report.tests_run = report.checks[0].tests_run = 0;
    if (kind === "failed") report.failed_tests = report.checks[0].failed_tests = 1;
    if (kind === "stale") report.tree_sha256 = "older delivery";
    if (kind === "modified raw") writeFileSync(report.checks[0].evidence, "tampered log");
    if (kind === "missing raw") report.checks[0].evidence = join(f.dir, "absent.log");
    writeFileSync(evidence, JSON.stringify(report));
    f.handIn(kind === "missing" ? {} : { unit_results: evidence });
    const result = f.resume(), output = result.stdout.toString()+result.stderr.toString();
    expect(output, kind).toContain("handoff_sent_back");
    expect(output, kind).not.toContain('"outcome":"pass"');
    const state = JSON.parse(readFileSync(f.statePath, "utf8"));
    expect(state.stage, kind).toBe("unit_verify");
    expect(state.artifacts.unit_results, kind).toBeUndefined();
    expect(existsSync(f.marker), kind).toBe(false);
    expect(readFileSync(f.calls, "utf8"), kind).not.toContain("orchestration task-create");
  }
});

test("a worker whose turn never showed is redone only once its terminal is closed, never beside a live one", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-dead-turn-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  Bun.spawnSync(["git", "init", "-q", repo]);
  Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]);
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const init = Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "r"]);
  expect(init.exitCode, init.stderr.toString()).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), stage: "implement" }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: repo, poll_seconds: 1 }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "implement", handoff: join(dir, "h.json"), dispatch_receipt: join(dir, "receipt.json"),
    task: "task_impl", terminal: "term_worker", phase: "dispatching", sent_at: "2026-01-01T00:00:00Z" }));
  const connected = join(dir, "connected");
  writeFileSync(connected, "true");
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh
case "$1 $2" in
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_impl","status":"dispatched"}]}}' ;;
  'orchestration dispatch-show') echo '{"ok":true,"result":{"dispatch":{"id":"ctx"}}}' ;;
  'terminal show') echo '{"ok":true,"result":{"terminal":{"connected":'"$(cat '${connected}')"'}}}' ;;
  *) exit 99 ;;
esac
`);
  chmodSync(fakeOrca, 0o755);
  const redo = () => Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir, "--redo-reason", "the worker never started"], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca, HOME: dir } });
  // Past the wait, no heartbeat, but its terminal is still open: it may be working, so no second worker.
  expect(redo().stderr.toString()).toContain("is still working; let it hand in first (if it never started or stopped answering nudges, look at terminal term_worker and close it");
  // The coordinator looked and closed it: now the stage is redone.
  writeFileSync(connected, "false");
  expect(redo().stdout.toString()).toContain('"event":"handoff_sent_back","stage":"implement","task":"task_impl","by":"coordinator"');
});

test("a Plan whose work-package block cannot be used goes back to its author at hand-in, not after its review", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-plan-block-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  Bun.spawnSync(["git", "init", "-q", repo]);
  Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]);
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), stage: "plan" }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: repo, poll_seconds: 1 }));
  const plan = join(dir, "plan.md");
  writeFileSync(plan, "```workflow-work-packages\n" + JSON.stringify({ version: 1, integration_owner: "coordinator", tasks: [
    { id: "TASK-01", description: "a", depends_on: [], owned_paths: ["src"], validation: ["v"] },
    { id: "TASK-02", description: "b", depends_on: [], owned_paths: ["src/x.ts"], validation: ["v"] }] }) + "\n```\n");
  const handoff = join(dir, "handoff.json"); writeFileSync(handoff, JSON.stringify({ stage: "plan", outcome: "done", artifacts: { plan } }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "plan", handoff, dispatch_receipt: join(dir, "receipt.json"),
    task: "task_plan", terminal: "term_planner", phase: "dispatched", sent_at: new Date().toISOString() }));
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_plan","status":"completed","result":"{\\"outcome\\":\\"succeeded\\",\\"reportedBy\\":\\"term_planner\\"}"}]}}'; exit 0; fi
exit 99
`);
  chmodSync(fakeOrca, 0o755);
  const result = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca, HOME: dir } });
  // Overlapping ownership: the author is told now, while the Plan can still change.
  expect(result.stdout.toString(), result.stderr.toString()).toContain('"event":"handoff_sent_back","stage":"plan"');
  expect(result.stdout.toString()).toContain("workflow-work-packages block is not usable");
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("plan");
});

// A Run built by workflowctl init, then moved to the stage under test.
function stagedRun(prefix: string, patch: (state: any, dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "request"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  patch(state, dir);
  writeFileSync(statePath, JSON.stringify(state));
  const read = () => JSON.parse(readFileSync(statePath, "utf8"));
  const runner = (env: Record<string, string>, ...args: string[]) => Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir, ...args], { env: { ...process.env, ...env } });
  const taskTexts = () => existsSync(join(dir, "tasks")) ? readdirSync(join(dir, "tasks")).map(name => readFileSync(join(dir, "tasks", name), "utf8")) : [];
  return { dir, statePath, read, runner, taskTexts };
}
const fileSha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
// Orca that lists the given tasks, closes terminals, and refuses anything else (so a new dispatch stops the runner).
function listingOrca(dir: string, tasks: object[]) {
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then echo '${JSON.stringify({ ok: true, result: { tasks } })}'; exit 0; fi
if [ "$1 $2" = "terminal close" ]; then echo '{"ok":true,"result":{"closed":1}}'; exit 0; fi
exit 99
`);
  chmodSync(fake, 0o755);
  return fake;
}

test.each(["e2e_verify", "code_review", "test_fix"])("new %s dispatch records one-handoff repair ownership and test timing", stage => {
  const run = stagedRun("workflow-one-handoff-", (state, dir) => {
    expect(Bun.spawnSync(["git", "init", "-q", dir]).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "-C", dir, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]).exitCode).toBe(0);
    if (stage === "test_fix") fixtureOrigin(dir);
    const spec = join(dir, "spec.md"), plan = join(dir, "plan.md");
    writeFileSync(spec, "REQ-1\n"); writeFileSync(plan, "approved plan\n");
    state.stage = stage; state.repo_path = dir;
    state.artifacts.spec = { path: spec, sha256: fileSha(spec) };
    state.artifacts.plan = { path: plan, sha256: fileSha(plan) };
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: dir, poll_seconds: 1, worker_agent: "codex" }));
  });
  const fake = listingOrca(run.dir, []);
  const terminal = { handle: "term_w", ptyId: "pty", incarnationId: "boot", agentIdentity: "codex", worktreePath: run.dir, connected: true, writable: true };
  writeFileSync(fake, readFileSync(fake, "utf8").replace("\nexit 99\n", `
if [ "$1 $2" = "terminal create" ] || [ "$1 $2" = "terminal show" ]; then echo '${JSON.stringify({ ok: true, result: { terminal } })}'; exit 0; fi
if [ "$1 $2" = "terminal wait" ]; then echo '{"ok":true,"result":{"wait":{"satisfied":false,"status":"running"}}}'; exit 0; fi
exit 99
`));
  const result = run.runner({ ORCA_ADE_BIN: fake });
  expect(existsSync(join(run.dir, "runner-pending.json")), result.stdout.toString() + result.stderr.toString()).toBe(true);
  const pending = JSON.parse(readFileSync(join(run.dir, "runner-pending.json"), "utf8"));
  if (stage === "test_fix") expect(JSON.parse(readFileSync(join(run.dir, "carried-mark.json"), "utf8")).contract.qa_self_fix).toBe(true);
  else expect(stage === "e2e_verify" ? pending.qa_self_fix : pending.cr_self_fix).toBe(true);
  const text = run.taskTexts().find(item => item.includes(`Stage: ${stage}`));
  expect(text).toContain("one final handoff");
  expect(text).toContain("Do not run a full suite after each repair");
  expect(text).toContain("full suite only when the impact or uncertainty actually requires it");
  expect(text).not.toContain("If you cannot finish the fix, hand in fail");
});

test("after a requirement change the code review is told to recheck old code against the new requirement", () => {
  const run = stagedRun("workflow-runner-change-review-", (state, dir) => {
    const spec = join(dir, "spec.md"), proposal = join(dir, "change-proposal.md");
    writeFileSync(spec, "REQ-1\n"); writeFileSync(proposal, "首次接入沉淀改成等旧邮件拉完才触发\n");
    state.stage = "code_review"; state.repo_path = dir;
    state.artifacts.spec = { path: spec, sha256: fileSha(spec) };
    state.artifacts.change_proposal = { path: proposal, sha256: fileSha(proposal) };
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: dir, poll_seconds: 1 }));
  });
  run.runner({ ORCA_ADE_BIN: listingOrca(run.dir, []) });
  const text = run.taskTexts().find(item => item.includes("Stage: code_review"));
  expect(text).toContain("This Run took a requirement change");
  expect(text).toContain(join(run.dir, "change-proposal.md"));
  expect(text).toContain("code written before the change that relies on something the change altered");
  expect(text).toContain("Do not run an endless foreground command");
  expect(text).toContain("do not create timers, scheduled jobs or periodic background loops for unsolicited progress reports or notifications");
  expect(text).toContain("after an ask timeout, resume the same question ID silently");
  expect(text).toContain("whenever the runner or coordinator asks for progress or gives an instruction, respond promptly");
  expect(text).toContain("Keep the preamble's heartbeat cadence");
  expect(text).toContain("workflow-wait.ts");
  expect(text).toContain("Use structured state for the exact operation");
  expect(text).toContain("authorization/resumption");
  expect(text).toContain("unknown irreversible action result must never be retried");
});

test("a blocked Run is redone from the stage that blocked it, and the worker gets the reason", () => {
  const run = stagedRun("workflow-runner-blocked-", (state, dir) => {
    const spec = join(dir, "spec.md"); writeFileSync(spec, "REQ-1\n");
    state.artifacts.spec = { path: spec, sha256: fileSha(spec) };
    state.stage = "blocked";
    state.history = [{ at: "2026-10-01T00:00:00Z", from: "spec_review", outcome: "blocked", to: "blocked" }];
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1 }));
  });
  const env = { ORCA_ADE_BIN: listingOrca(run.dir, []) };
  expect(run.runner(env).stdout.toString()).toContain('"event":"paused","stage":"blocked"');
  run.runner(env, "--redo-reason", "the reviewer's sandbox works again");
  expect(run.read().stage).toBe("spec_review");
  expect(run.read().history.at(-1)).toMatchObject({ from: "blocked", to: "spec_review", details: { blocked_at: "spec_review" } });
  expect(run.taskTexts().some(text => text.includes("Stage: spec_review") && text.includes("the reviewer's sandbox works again"))).toBe(true);
});

test("a merge hand-in that fails the runner's checks goes back to the merge worker; the coordinator can redo it or send the Run back to the tests", () => {
  let repo = "", head = "";
  const run = stagedRun("workflow-runner-merge-redo-", (state, dir) => {
    repo = join(dir, "repo"); mkdirSync(repo);
    expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]).exitCode).toBe(0);
    head = Bun.spawnSync(["git", "-C", repo, "rev-parse", "HEAD"]).stdout.toString().trim();
    writeFileSync(join(repo, "scratch.txt"), "an untracked file the merge does not care about\n");
    const approval = join(dir, "merge-approval.json"); writeFileSync(approval, "{}");
    state.stage = "merge";
    state.artifacts.merge_approval = { path: approval, sha256: fileSha(approval) };
    writeFileSync(join(dir, "main-sync.json"), JSON.stringify({ result: "merge_conflict", main: head, base: head, files: ["a.txt"] }));
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1, unit_command: "true" }));
    const handoff = join(dir, "merge-handoff.json"); writeFileSync(handoff, JSON.stringify({ outcome: "done" }));
    writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "merge", handoff, task: "task_merge", terminal: "term_merge", dispatch_receipt: join(dir, "r.json"), phase: "dispatched", sent_at: new Date().toISOString() }));
  });
  const env = { ORCA_ADE_BIN: listingOrca(run.dir, [{ id: "task_merge", status: "completed", result: JSON.stringify({ outcome: "succeeded", reportedBy: "term_merge" }) }]) };
  const first = run.runner(env);
  // Untracked files are not an unfinished merge; HEAD that is no merge goes back to the worker, not a dead stop.
  expect(first.stderr.toString()).not.toContain("not fully resolved");
  expect(first.stdout.toString()).toContain('"event":"handoff_sent_back","stage":"merge"');
  expect(run.taskTexts().some(text => text.includes("Stage: merge") && text.includes("HEAD is not the merge of main"))).toBe(true);
  // The coordinator redoes the merge with its own words.
  writeFileSync(join(run.dir, "merge-handoff.json"), JSON.stringify({ outcome: "done" }));
  writeFileSync(join(run.dir, "runner-pending.json"), JSON.stringify({ stage: "merge", handoff: join(run.dir, "merge-handoff.json"), task: "task_merge", terminal: "term_merge", dispatch_receipt: join(run.dir, "r.json"), phase: "dispatched", sent_at: new Date().toISOString() }));
  writeFileSync(join(run.dir, "send-backs.json"), "[]");
  writeFileSync(join(run.dir, "main-sync.json"), JSON.stringify({ result: "merge_conflict", main: head, base: "0".repeat(40), files: ["a.txt"] }));
  run.runner(env, "--redo-reason", "commit the merge of main, not a plain commit");
  expect(run.taskTexts().some(text => text.includes("commit the merge of main, not a plain commit"))).toBe(true);
  // Or the coordinator sends the Run back to the tests: the merge approval is void and must be given again.
  writeFileSync(join(run.dir, "runner-pending.json"), JSON.stringify({ accepted: true }));
  run.runner(env, "--back-to", "unit_verify", "--reason", "the conflict resolution also changed b.txt; the user wants it kept");
  expect(run.read().stage).toBe("implement");
  expect(run.read().artifacts.merge_approval).toBeUndefined();
});

test("the Issue stage waits for skip authorization when Issues are off, and reports a closed Issue", () => {
  const issueRun = (prefix: string, gh: string, issueUrl?: string) => stagedRun(prefix, (state, dir) => {
    const spec = join(dir, "spec.md"); writeFileSync(spec, "REQ-1\n");
    state.artifacts.spec = { path: spec, sha256: fileSha(spec) };
    state.stage = "issue";
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1, ...(issueUrl ? { issue_url: issueUrl } : {}) }));
    writeFileSync(join(dir, "gh"), gh); chmodSync(join(dir, "gh"), 0o755);
  });
  const off = issueRun("workflow-runner-issue-off-", `#!/bin/sh\nif [ "$1" = repo ]; then echo '{"nameWithOwner":"example/repo","hasIssuesEnabled":false}'; exit 0; fi\nexit 2\n`);
  const result = off.runner({ ORCA_ADE_BIN: listingOrca(off.dir, []), PATH: `${off.dir}:${process.env.PATH}` });
  expect(result.stdout.toString()).toContain('"event":"issue_skip_requires_user"');
  expect(off.read().stage).toBe("issue");
  expect(off.read().artifacts.issue).toBeUndefined();
  const url = "https://github.com/example/repo/issues/9";
  const closed = issueRun("workflow-runner-issue-closed-", `#!/bin/sh
if [ "$1" = repo ]; then echo '{"nameWithOwner":"example/repo","hasIssuesEnabled":true}'; exit 0; fi
if [ "$1 $2" = "issue view" ]; then echo '{"number":9,"url":"${url}","state":"CLOSED","comments":[]}'; exit 0; fi
if [ "$1 $2" = "issue comment" ]; then exit 0; fi
exit 2
`, url);
  const paused = closed.runner({ ORCA_ADE_BIN: listingOrca(closed.dir, []), PATH: `${closed.dir}:${process.env.PATH}` });
  expect(paused.exitCode, paused.stderr.toString()).toBe(0);
  expect(paused.stdout.toString()).toContain('"event":"issue_closed"');
  expect(closed.read().stage).toBe("plan");
});

test("a Spec handed in outside the Git worktree goes back to its author", () => {
  const run = stagedRun("workflow-runner-spec-outside-", (state, dir) => {
    mkdirSync(join(dir, "repo"));
    const spec = join(dir, "spec.md"); writeFileSync(spec, "REQ-1\n");
    const handoff = join(dir, "spec-handoff.json"); writeFileSync(handoff, JSON.stringify({ outcome: "done", artifacts: { spec } }));
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: join(dir, "repo"), poll_seconds: 1 }));
    writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "spec", handoff, task: "task_spec", terminal: "term_spec", dispatch_receipt: join(dir, "r.json"), phase: "dispatched", sent_at: new Date().toISOString() }));
  });
  const result = run.runner({ ORCA_ADE_BIN: listingOrca(run.dir, [{ id: "task_spec", status: "completed", result: JSON.stringify({ outcome: "succeeded", reportedBy: "term_spec" }) }]) });
  expect(result.stdout.toString()).toContain('"event":"handoff_sent_back","stage":"spec"');
  expect(result.stdout.toString()).toContain("inside the Git worktree");
  expect(run.read().stage).toBe("spec");
});

test("a package hand-in is read for whether it finished, not matched against words like error", () => {
  for (const [note, phase] of [['{"outcome":"done, fixed 2 errors"}', "completed"], ['{"outcome":"failed: build broken"}', "failed"], ["not json at all", "failed"]] as const) {
    let progressFile = "";
    const run = stagedRun("workflow-runner-package-read-", (state, dir) => {
      const repo = join(dir, "repo"); mkdirSync(repo);
      expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
      expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]).exitCode).toBe(0);
      const plan = join(dir, "plan.md");
      writeFileSync(plan, `\`\`\`workflow-work-packages\n${JSON.stringify({ version: 1, integration_owner: "coordinator", tasks: [
        { id: "TASK-01", description: "API", depends_on: [], owned_paths: ["api.py"], validation: ["check"] },
        { id: "TASK-02", description: "UI", depends_on: [], owned_paths: ["ui.py"], validation: ["check"] }] })}\n\`\`\`\n`);
      state.stage = "implement"; state.repo_path = repo;
      state.artifacts.plan = { path: plan, sha256: fileSha(plan) };
      writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
      const handoff = join(dir, "one-handoff.json"); writeFileSync(handoff, note);
      progressFile = join(dir, "parallel-implementation.json");
      writeFileSync(progressFile, JSON.stringify({ plan_sha256: fileSha(plan), baseline_dirty: {}, packages: {
        "TASK-01": { id: "TASK-01", phase: "dispatched", task: "task_one", terminal: "term_one", handoff, task_file: join(dir, "one.txt") },
        "TASK-02": { id: "TASK-02", phase: "completed", task: "task_two", terminal: "term_two", handoff: join(dir, "two.json"), task_file: join(dir, "two.txt") } } }));
    });
    run.runner({ ORCA_ADE_BIN: listingOrca(run.dir, [
      { id: "task_one", status: "completed", result: JSON.stringify({ outcome: "succeeded", reportedBy: "term_one" }) }]) });
    expect(JSON.parse(readFileSync(progressFile, "utf8")).packages["TASK-01"].phase).toBe(phase);
  }
});

test("a package hand-in that differs only in form is accepted; a failed package is redone alone, and a requirement change is not held up by it", () => {
  let progressFile = "";
  const run = stagedRun("workflow-runner-package-redo-", (state, dir) => {
    const repo = join(dir, "repo"); mkdirSync(repo);
    expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]).exitCode).toBe(0);
    const plan = join(dir, "plan.md"), spec = join(dir, "spec.md");
    writeFileSync(spec, "REQ-1\n");
    writeFileSync(plan, `\`\`\`workflow-work-packages\n${JSON.stringify({ version: 1, integration_owner: "coordinator", tasks: [
      { id: "TASK-01", description: "API", depends_on: [], owned_paths: ["api.py"], validation: ["check"] },
      { id: "TASK-02", description: "UI", depends_on: [], owned_paths: ["ui.py"], validation: ["check"] },
    ] })}\n\`\`\`\n`);
    state.stage = "implement"; state.repo_path = repo;
    state.artifacts.spec = { path: spec, sha256: fileSha(spec) };
    state.artifacts.plan = { path: plan, sha256: fileSha(plan) };
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
    const handoff = join(dir, "one-handoff.json");
    writeFileSync(handoff, JSON.stringify({ package_id: "api", outcome: "Completed", summary: "done" })); // no changed_paths
    progressFile = join(dir, "parallel-implementation.json");
    writeFileSync(progressFile, JSON.stringify({ plan_sha256: fileSha(plan), baseline_dirty: {}, packages: {
      "TASK-01": { id: "TASK-01", phase: "dispatched", task: "task_one", terminal: "term_one", handoff, task_file: join(dir, "one.txt") },
      "TASK-02": { id: "TASK-02", phase: "dispatched", task: "task_two", terminal: "term_two", handoff: join(dir, "two-handoff.json"), task_file: join(dir, "two.txt") },
    } }));
  });
  const env = { ORCA_ADE_BIN: listingOrca(run.dir, [
    { id: "task_one", status: "completed", result: JSON.stringify({ outcome: "succeeded", reportedBy: "term_one" }) },
    { id: "task_two", status: "failed", result: JSON.stringify({ outcome: "failed", reportedBy: "term_two" }) }]) };
  const first = run.runner(env);
  expect(first.stderr.toString()).toContain("--redo-package TASK-02");
  let progress = JSON.parse(readFileSync(progressFile, "utf8"));
  expect(progress.packages["TASK-01"].phase).toBe("completed");
  expect(progress.packages["TASK-02"].phase).toBe("failed");
  // It stays stopped (no endless polling) until the coordinator redoes it.
  expect(run.runner(env).stderr.toString()).toContain("--redo-package TASK-02");
  run.runner(env, "--redo-reason", "use the new UI toolkit", "--redo-package", "TASK-02");
  progress = JSON.parse(readFileSync(progressFile, "utf8"));
  expect(progress.packages["TASK-01"].phase).toBe("completed");
  // The redo was dispatched; this fake Orca answers nothing, so the dispatch never reached it and the package waits to be sent again.
  expect(progress.packages["TASK-02"].phase).toBe("pending");
  expect(readFileSync(progress.packages["TASK-02"].task_file, "utf8")).toContain("use the new UI toolkit");
  // A requirement change waits for packages at work, not for one that stopped.
  progress.packages["TASK-02"].phase = "failed"; writeFileSync(progressFile, JSON.stringify(progress));
  writeFileSync(run.statePath, JSON.stringify({ ...run.read(), changes: [{ text: "也改按钮", actor: "owner", channel: "conversation", requested_at: "2026-10-01T00:00:00Z", requested_stage: "implement" }] }));
  run.runner(env);
  expect(run.read().stage).toBe("change_proposal");
  // The change's worker is told what the stopped package left undone, so that work is not dropped.
  expect(run.taskTexts().find(text => text.includes("requirement change was raised"))).toContain('did not finish: [{"id":"TASK-02","phase":"failed"');
});

test("a package that failed before its turn was confirmed, or after asking a question, is redone with the user's answer", () => {
  let progressFile = "";
  const run = stagedRun("workflow-runner-package-redo-answer-", (state, dir) => {
    const repo = join(dir, "repo"); mkdirSync(repo);
    expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]).exitCode).toBe(0);
    const plan = join(dir, "plan.md"), spec = join(dir, "spec.md");
    writeFileSync(spec, "REQ-1\n");
    writeFileSync(plan, `\`\`\`workflow-work-packages\n${JSON.stringify({ version: 1, integration_owner: "coordinator", tasks: [
      { id: "TASK-01", description: "API", depends_on: [], owned_paths: ["api.py"], validation: ["check"] },
      { id: "TASK-02", description: "UI", depends_on: [], owned_paths: ["ui.py"], validation: ["check"] },
    ] })}\n\`\`\`\n`);
    state.stage = "implement"; state.repo_path = repo;
    state.artifacts.spec = { path: spec, sha256: fileSha(spec) };
    state.artifacts.plan = { path: plan, sha256: fileSha(plan) };
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
    // TASK-01's dispatch was sent but never confirmed; its Task then failed.
    const receipt = join(dir, "one-receipt.json");
    writeFileSync(receipt, JSON.stringify({ run: "run_test", from: "term_coordinator", worktree: `path:${repo}`, task: "task_one", dispatch: "ctx_one", terminal: "term_one" }));
    // TASK-02's worker asked a question and then stopped; the user answered afterwards.
    mkdirSync(join(dir, "questions"));
    writeFileSync(join(dir, "questions", "msg_two.json"), JSON.stringify({ id: "msg_two", task_id: "task_two", stage: "implement", status: "orphaned", text: "Which toolkit?" }));
    progressFile = join(dir, "parallel-implementation.json");
    writeFileSync(progressFile, JSON.stringify({ plan_sha256: fileSha(plan), baseline_dirty: {}, packages: {
      "TASK-01": { id: "TASK-01", phase: "dispatching", handoff: join(dir, "one-handoff.json"), task_file: join(dir, "one.txt"), dispatch_receipt: receipt, sent_at: new Date().toISOString() },
      "TASK-02": { id: "TASK-02", phase: "dispatched", task: "task_two", terminal: "term_two", handoff: join(dir, "two-handoff.json"), task_file: join(dir, "two.txt") },
    } }));
  });
  const fake = join(run.dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then echo '${JSON.stringify({ ok: true, result: { tasks: [
    { id: "task_one", run_id: "run_test", status: "failed", created_by_terminal_handle: "term_coordinator", dispatch_id: "ctx_one", assignee_handle: "term_one" },
    { id: "task_two", run_id: "run_test", status: "failed", result: JSON.stringify({ outcome: "failed", reportedBy: "term_two" }) }] } })}'; exit 0; fi
if [ "$1 $2" = "orchestration dispatch-show" ]; then echo '${JSON.stringify({ ok: true, result: { dispatch: { id: "ctx_one", run_id: "run_test", task_id: "task_one", creator_handle: "term_coordinator", assignee_handle: "term_one" } } })}'; exit 0; fi
if [ "$1 $2" = "terminal close" ]; then echo '{"ok":true,"result":{"closed":1}}'; exit 0; fi
exit 99
`);
  chmodSync(fake, 0o755);
  const env = { ORCA_ADE_BIN: fake };
  run.runner(env);
  let progress = JSON.parse(readFileSync(progressFile, "utf8"));
  expect(progress.packages["TASK-01"]).toMatchObject({ phase: "failed", task: "task_one" });
  expect(progress.packages["TASK-02"].phase).toBe("failed");
  // Not yet answered: the redo waits for the answer.
  expect(run.runner(env, "--redo-reason", "again", "--redo-package", "TASK-02").stderr.toString()).toContain("unanswered question");
  const question = join(run.dir, "questions", "msg_two.json");
  // Still with the user (not yet seen as orphaned): an answer after the redo would reach nobody, so it waits too.
  writeFileSync(question, JSON.stringify({ ...JSON.parse(readFileSync(question, "utf8")), status: "awaiting_user" }));
  expect(run.runner(env, "--redo-reason", "again", "--redo-package", "TASK-02").stderr.toString()).toContain("unanswered question");
  writeFileSync(question, JSON.stringify({ ...JSON.parse(readFileSync(question, "utf8")), status: "answered_late", answer: "Use the new toolkit" }));
  const redo = run.runner(env, "--redo-reason", "again", "--redo-package", "TASK-02");
  expect(redo.stdout.toString(), redo.stderr.toString()).toContain('"event":"package_redo"');
  expect(JSON.parse(readFileSync(question, "utf8")).applied_late).toBe(true);
  const one = run.runner(env, "--redo-reason", "retry", "--redo-package", "TASK-01");
  expect(one.stdout.toString(), one.stderr.toString()).toContain('"event":"package_redo","package":"TASK-01"');
  progress = JSON.parse(readFileSync(progressFile, "utf8"));
  expect(progress.packages["TASK-02"].redo_reason).toContain("Use the new toolkit");
});

test("a package whose worker never started is redone from its receipt, and a stopped package keeps the user's late answer for its redo", () => {
  // Two packages; `setup` says what state each is in.
  const packaged = (prefix: string, packages: (dir: string, repo: string) => Record<string, object>) => {
    let progressFile = "";
    const run = stagedRun(prefix, (state, dir) => {
      const repo = join(dir, "repo"); mkdirSync(repo);
      expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
      expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]).exitCode).toBe(0);
      const plan = join(dir, "plan.md"), spec = join(dir, "spec.md");
      writeFileSync(spec, "REQ-1\n");
      writeFileSync(plan, `\`\`\`workflow-work-packages\n${JSON.stringify({ version: 1, integration_owner: "coordinator", tasks: [
        { id: "TASK-01", description: "API", depends_on: [], owned_paths: ["api.py"], validation: ["check"] },
        { id: "TASK-02", description: "UI", depends_on: [], owned_paths: ["ui.py"], validation: ["check"] },
      ] })}\n\`\`\`\n`);
      state.stage = "implement"; state.repo_path = repo;
      state.artifacts.spec = { path: spec, sha256: fileSha(spec) };
      state.artifacts.plan = { path: plan, sha256: fileSha(plan) };
      writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
      progressFile = join(dir, "parallel-implementation.json");
      writeFileSync(progressFile, JSON.stringify({ plan_sha256: fileSha(plan), baseline_dirty: {}, packages: packages(dir, repo) }));
    });
    const fake = join(run.dir, "fake-orca");
    writeFileSync(fake, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then echo '${JSON.stringify({ ok: true, result: { tasks: [
    { id: "task_one", run_id: "run_test", status: "dispatched", created_by_terminal_handle: "term_coordinator", dispatch_id: "ctx_one", assignee_handle: "term_one" },
    { id: "task_two", run_id: "run_test", status: "completed", result: JSON.stringify({ outcome: "succeeded", reportedBy: "term_two" }) }] } })}'; exit 0; fi
if [ "$1 $2" = "orchestration dispatch-show" ]; then echo '${JSON.stringify({ ok: true, result: { dispatch: { id: "ctx_one", run_id: "run_test", task_id: "task_one", creator_handle: "term_coordinator", assignee_handle: "term_one" } } })}'; exit 0; fi
if [ "$1 $2" = "terminal show" ]; then echo '{"ok":true,"result":{"terminal":{"connected":false}}}'; exit 0; fi
if [ "$1 $2" = "terminal close" ]; then echo '{"ok":true,"result":{"closed":1}}'; exit 0; fi
exit 99
`);
    chmodSync(fake, 0o755);
    return { run, progress: () => JSON.parse(readFileSync(progressFile, "utf8")), env: { ORCA_ADE_BIN: fake, ORCA_WORKFLOW_TURN_WAIT_SECONDS: "0" } };
  };
  const done = (dir: string) => ({ id: "TASK-02", phase: "completed", task: "task_done", terminal: "term_done", handoff: join(dir, "x.json"), task_file: join(dir, "x.txt") });

  // TASK-01 was sent, but its worker never started.
  const never = packaged("workflow-runner-package-never-started-", (dir, repo) => {
    const receipt = join(dir, "one-receipt.json");
    writeFileSync(receipt, JSON.stringify({ run: "run_test", from: "term_coordinator", worktree: `path:${repo}`, task: "task_one", dispatch: "ctx_one", terminal: "term_one", state: "turn_unconfirmed" }));
    return { "TASK-01": { id: "TASK-01", phase: "dispatching", handoff: join(dir, "one-handoff.json"), task_file: join(dir, "one.txt"), dispatch_receipt: receipt, sent_at: "2026-01-01T00:00:00Z" }, "TASK-02": done(dir) };
  });
  expect(never.run.runner(never.env).stderr.toString()).toContain("has not confirmed the original agent turn");
  const one = never.run.runner(never.env, "--redo-reason", "start again", "--redo-package", "TASK-01");
  expect(one.stdout.toString(), one.stderr.toString()).toContain('"event":"package_redo","package":"TASK-01"');

  // TASK-02's worker finished without a hand-in after the user answered its question late.
  const late = packaged("workflow-runner-package-late-answer-", dir => {
    mkdirSync(join(dir, "questions"));
    writeFileSync(join(dir, "questions", "msg_two.json"), JSON.stringify({ id: "msg_two", task_id: "task_two", stage: "implement", status: "answered_late", text: "Which toolkit?", answer: "The new one" }));
    return { "TASK-01": { ...done(dir), id: "TASK-01" }, "TASK-02": { id: "TASK-02", phase: "dispatched", task: "task_two", terminal: "term_two", handoff: join(dir, "two-handoff.json"), task_file: join(dir, "two.txt") } };
  });
  late.run.runner(late.env);
  const question = join(late.run.dir, "questions", "msg_two.json");
  expect(late.progress().packages["TASK-02"].phase).toBe("failed");
  expect(JSON.parse(readFileSync(question, "utf8")).applied_late).toBeUndefined(); // kept for the redo, not given to integration
  const two = late.run.runner(late.env, "--redo-reason", "leave a hand-in", "--redo-package", "TASK-02");
  expect(two.stdout.toString(), two.stderr.toString()).toContain('"event":"package_redo","package":"TASK-02"');
  expect(late.progress().packages["TASK-02"].redo_reason).toContain("The new one");
});

test("an accepted Plan changed before implementation names the ways on: restore the accepted copy, amend, or change", () => {
  const run = stagedRun("workflow-runner-plan-changed-", (state, dir) => {
    const plan = join(dir, "plan.md"); writeFileSync(plan, "T1\n");
    state.stage = "implement";
    state.artifacts.plan = { path: plan, sha256: fileSha(plan) };
    writeFileSync(plan, "T1 edited\n");
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1 }));
  });
  const error = run.runner({ ORCA_ADE_BIN: listingOrca(run.dir, []) }).stderr.toString();
  expect(error).toContain("accepted Plan changed");
  expect(error).toContain(join(run.dir, "accepted"));
  expect(error).toContain("amend");
});

test("a Spec author's question is taken in any plain shape; only no question or fewer than two options go back", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-question-shape-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: dir, poll_seconds: 1 }));
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_spec","status":"completed","result":"{\\"outcome\\":\\"succeeded\\",\\"reportedBy\\":\\"term_writer\\"}"}]}}'; exit 0; fi
exit 99
`);
  chmodSync(fakeOrca, 0o755);
  const handIn = (question: unknown) => {
    const handoff = join(dir, "handoff.json");
    writeFileSync(handoff, JSON.stringify({ stage: "spec", outcome: "needs_user", artifacts: {}, question }));
    writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "spec", handoff, dispatch_receipt: join(dir, "receipt.json"),
      task: "task_spec", terminal: "term_writer", phase: "dispatched", sent_at: new Date().toISOString() }));
    return Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca, HOME: dir } });
  };
  const one = handIn({ question: "保留 0 天？", options: ["允许"] });
  expect(one.stdout.toString(), one.stderr.toString()).toContain('"event":"handoff_sent_back","stage":"spec"');
  expect(one.stdout.toString()).toContain("at least two options");
  const plain = handIn({ question: "保留 0 天？", options: ["允许", { label: "不允许", impact: "只接受正整数" }] });
  expect(plain.stdout.toString(), plain.stderr.toString()).toContain('"event":"question_pending"');
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  expect(state.stage).toBe("clarify");
  expect(JSON.parse(readFileSync(state.pending_question.path, "utf8"))).toEqual({ question: "保留 0 天？", options: [{ label: "允许" }, { label: "不允许", impact: "只接受正整数" }] });
});

test("fix, docs and change-proposal workers are told the rules their hand-in is checked against", () => {
  const taskFor = (stage: string, extra: (state: any, dir: string) => void = () => {}) => {
    const dir = mkdtempSync(join(tmpdir(), `workflow-runner-task-${stage}-`));
    expect(Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflowctl.ts"), "init", "--run-dir", dir, "--request", "r"]).exitCode).toBe(0);
    const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
    state.stage = stage; state.repo_path = dir;
    extra(state, dir);
    if (["implement", "test_fix"].includes(stage)) fixtureOrigin(dir);
    writeFileSync(statePath, JSON.stringify(state));
    // The code review reads the cross-model-review skill from the shared skills.
    mkdirSync(join(dir, ".shared-agent-skills/codex/cross-model-review"), { recursive: true });
    writeFileSync(join(dir, ".shared-agent-skills/codex/cross-model-review/SKILL.md"), "review");
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: dir, poll_seconds: 1, worker_agent: "codex" }));
    Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: "/bin/false", HOME: dir } });
    const [file] = readdirSync(join(dir, "tasks"));
    return readFileSync(join(dir, "tasks", file), "utf8");
  };
  // The author kept from an earlier stage is on Codex (the stage's agent), now out of quota: it is let go, the fix goes to Claude in a new terminal.
  {
    const dir = mkdtempSync(join(tmpdir(), "workflow-runner-author-quota-"));
    expect(Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflowctl.ts"), "init", "--run-dir", dir, "--request", "r"]).exitCode).toBe(0);
    const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
    state.stage = "test_fix"; state.repo_path = dir; fixtureOrigin(dir); writeFileSync(statePath, JSON.stringify(state));
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: dir, poll_seconds: 1, worker_agent: "codex" }));
    writeFileSync(join(dir, "authors.json"), JSON.stringify({ RD: { terminal: "term_author", task: "task_impl", agent: "codex" } }));
    const quotaFile = join(dir, "quota.json");
    writeFileSync(quotaFile, JSON.stringify({ codex: { until: new Date(Date.now() + 3_600_000).toISOString(), reason: "limit", at: new Date().toISOString() } }));
    const run = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: "/bin/false", HOME: dir, ORCA_WORKFLOW_QUOTA_FILE: quotaFile } });
    expect(run.stdout.toString(), run.stderr.toString()).toContain('"event":"agent_fallback","stage":"test_fix","agent":"claude"');
    expect(JSON.parse(readFileSync(join(dir, "authors.json"), "utf8")).RD).toBeUndefined();
  }
  // A change the user asked to land directly: implemented in the test loop, checked against their words, recorded by the docs stage, named in the report.
  const landed = (stage: string) => taskFor(stage, state => { state.bugs = [{ kind: "change", text: "用法里加一行示例", actor: "o", channel: "conversation", requested_at: "t", requested_stage: "e2e_verify", applied_at: "2026-10-06T00:00:00.000Z" }]; state.history = []; });
  expect(landed("test_fix")).toContain('These changes the user asked to land directly, in their own words (not in the accepted Spec or Plan): ["用法里加一行示例"]. Implement them');
  expect(landed("e2e_verify")).toContain("Fix product defects you reproduce in this same QA task");
  expect(landed("e2e_verify")).toContain("then recheck in the real environment");
  expect(landed("e2e_verify")).toContain("the user's words win");
  // A developer is told why not to run the unit tests after every small change, and plans when to run them; reviewers and testers are not told so.
  expect(landed("test_fix")).toContain("Running the unit tests after every small change takes a lot of time");
  for (const stage of ["review_fix"]) expect(landed(stage)).toContain("Running the unit tests after every small change takes a lot of time");
  for (const stage of ["code_review", "e2e_verify", "docs_update"]) expect(landed(stage)).not.toContain("Running the unit tests after every small change");
  // Whoever repairs is told how to solve a problem, when to stop, and to keep evidence small; writers of documents are not.
  for (const stage of ["test_fix", "review_fix", "code_review", "e2e_verify"]) {
    expect(landed(stage)).toContain("the superpowers systematic-debugging skill");
    expect(landed(stage)).toContain("not with a patch over the symptom");
    expect(landed(stage)).toContain("make a small local refactor");
    expect(landed(stage)).toContain("without changing the existing architecture");
    expect(landed(stage)).toContain("after three rounds of repair and retest");
    // The problem that would not give way does not hold up the rest of the work while the coordinator decides.
    expect(landed(stage)).toContain("whether the key part of the problem is solved");
    expect(landed(stage)).toContain("go on with the work that does not depend on it");
    expect(landed(stage)).toContain("The Run directory holds only the files this workflow asks you for");
  }
  expect(landed("docs_update")).not.toContain("after three rounds of repair and retest");
  // Only real-device checks carry screenshots: QA keeps a few that show the result, the PR commits and shows them, other stages are not asked.
  expect(landed("e2e_verify")).toContain("For each criterion verified on a real device, keep one to three screenshots");
  expect(landed("create_pr")).toContain("Commit the real-device screenshots the verification record lists for the PR with it");
  expect(landed("create_pr")).toContain("blob/COMMIT/PATH?raw=true");
  for (const stage of ["review_fix", "code_review", "docs_update"]) expect(landed(stage)).not.toContain("real-device screenshots");
  // QA verifies what the criteria ask and no more, and hands in what it could verify instead of waiting on a device.
  expect(landed("e2e_verify")).toContain("Verify what each acceptance criterion asks, and no more");
  expect(landed("e2e_verify")).toContain("judge it on the facts and the outcome, not its wording");
  // Rules are held strictly; the rest is QA's own call by the user's need, and what QA cannot settle goes to the PM's judgment, then the user.
  expect(landed("e2e_verify")).toContain("Judge the rest yourself by whether the user's need is met");
  expect(landed("e2e_verify")).toContain("workflow-pm-judge.ts --run-dir");
  expect(landed("e2e_verify")).toContain("what the PM left open is the user's call, what it did not answer the coordinator judges first");
  expect(landed("docs_update")).not.toContain("workflow-pm-judge.ts");
  expect(landed("e2e_verify")).toContain("hand in unavailable, listing each criterion left unverified");
  expect(landed("e2e_verify")).toContain("do not build a new simulated environment");
  // Progress messages are filed unread and a question is short, for everyone; only those who change code fix within the Spec without asking.
  for (const stage of ["test_fix", "e2e_verify", "docs_update"]) expect(landed(stage)).toContain("Send progress as heartbeats: they are filed without anyone reading them");
  for (const stage of ["test_fix", "review_fix", "code_review", "e2e_verify"]) expect(landed(stage)).toContain("Do not ask permission for a fix that stays within the accepted Spec and Plan");
  expect(landed("docs_update")).not.toContain("Do not ask permission for a fix");
  expect(landed("e2e_verify")).toContain("when the answer is that it cannot be provided now, finish those and hand in unavailable");
  expect(landed("code_review")).toContain("review it against the user's words, not as work beyond the Spec");
  expect(landed("docs_update")).toContain("each requirement or acceptance criterion it changed");
  expect(landed("docs_update")).toContain("it was not in the Plan");
  // QA checks the reported change and documents record it after QA passes.
  expect(landed("docs_update")).toContain("append it to the Spec's final-status note as a note added during implementation");
  expect(landed("report")).toContain("the changes the user asked to land directly");
  // Once documents record the change, later checks still take the user's words over the Spec.
  for (const stage of ["e2e_verify", "code_review"]) {
    const later = taskFor(stage, state => { state.bugs = [{ kind: "change", text: "旧的那条", actor: "o", channel: "conversation", requested_at: "t", requested_stage: "e2e_verify", applied_at: "2026-10-06T00:00:00.000Z" }];
      state.history = [{ at: "2026-10-06T00:20:00.000Z", from: "docs_update", outcome: "done", to: "docs_review" }]; });
    expect(later).not.toContain("These landed in this round");
    expect(later).toContain('["旧的那条"]. The accepted Spec does not list them yet');
  }
  // The docs stage is told only those since the documents last passed review.
  expect(taskFor("docs_update", (state, dir) => { state.bugs = [{ kind: "change", text: "已记过的", actor: "o", channel: "conversation", requested_at: "t", requested_stage: "e2e_verify", applied_at: "2026-10-06T00:00:00.000Z" }];
    writeFileSync(join(dir, "verified-trees.json"), JSON.stringify({ docs_at: "2026-10-06T00:30:00.000Z" })); })).not.toContain("已记过的");
  // The one review after the loop is told about them too, so it does not read them as beyond the Spec.
  expect(taskFor("code_review", (state, dir) => { state.bugs = [{ kind: "change", text: "用法里加一行示例", actor: "o", channel: "conversation", requested_at: "t", requested_stage: "e2e_verify", applied_at: "2026-10-06T00:00:00.000Z" }]; state.history = [];
    mkdirSync(join(dir, ".shared-agent-skills", "codex", "cross-model-review"), { recursive: true }); writeFileSync(join(dir, ".shared-agent-skills", "codex", "cross-model-review", "SKILL.md"), "# review\n"); })).toContain("review it against the user's words, not as work beyond the Spec");
  // The PR's task writes the delivery report too (one agent owns both steps), and is told everything the report must name.
  const prTask = taskFor("create_pr", (state, dir) => { state.history = [{ at: "t", from: "docs_update", outcome: "code_changed", to: "unit_verify", details: { trigger: "code_changed.redo", reason: "only the first argument is used now" } },
      { at: "t2", from: "code_review", outcome: "pass", to: "docs_update" }, { at: "t3", from: "e2e_verify", outcome: "pass", to: "code_review" }];
    const unit = join(dir, "unit-for-report.json"); writeFileSync(unit, JSON.stringify({ tests_run: 42, checks: [{ status: "fresh", failed_tests: 0 }, { status: "fresh", failed_tests: 2 }, { status: "carried", failed_tests: 0 }] }));
    const review = join(dir, "review-for-report.json"); writeFileSync(review, JSON.stringify({ blocking_count: 0, findings: [{ severity: "medium" }, { severity: "low" }, { severity: "low" }], reviews: [{ source: "claude" }], unavailable: [{ source: "codex", reason: "no quota" }] }));
    state.artifacts.unit_results = { path: unit, sha256: "x" }; state.artifacts.code_review = { path: review, sha256: "y" }; });
  // What the runner already holds is written out for the report's author to copy, not counted again from the artifacts.
  expect(prTask).toContain("do not go through the artifacts again to count or collect them");
  const facts = readFileSync(prTask.match(/in (\S+report-facts\.md)/)![1], "utf8");
  expect(facts).toContain("本次实际执行的检查 2 项、沿用旧结果的检查 1 项；本次执行的测试共 42 条，失败 2 条");
  expect(facts).toContain("真实环境测试：最近一次结果为 pass");
  expect(facts).toContain("共交稿 1 次；完成审查的模型：claude；未能审查的：codex（no quota）；最终致命和严重问题 0 个；列出未修的问题：medium 1 个、low 2 个");
  expect(facts).toContain("在 docs_update 因 code_changed.redo 回到 unit_verify：only the first argument is used now");
  expect(facts).toContain("## 跳过或沿用的步骤\n\n无");
  expect(facts).toContain("建好或更新 PR 后填它的完整网址和这次推送后的短提交号");
  // A mode without the documents stage: the PR's task adds the changelog entry, and the report says the documents were left.
  const fastPr = taskFor("create_pr", (state, dir) => { state.development_mode = "fast"; state.development_profile = { omit_stages: ["spec_review", "plan_review", "e2e_verify", "docs_update", "docs_review"], workflow_sha256: state.workflow_sha256 };
    // The PR is being pushed to again (after a repair): the commit on record is the previous round's and is not offered for copying.
    const oldPr = join(dir, "old-pr.json"); writeFileSync(oldPr, JSON.stringify({ url: "https://github.com/example/repo/pull/7", head_commit: "0ldc0mm1t0000000" }));
    const oneRound = join(dir, "one-round-review.json"); writeFileSync(oneRound, JSON.stringify({ blocking_count: 0, findings: [], reviews: [{ source: "codex" }, { source: "claude", rounds: "first" }] }));
    // Findings left unfixed by earlier rounds are kept in the Run's running list; the latest review reported none.
    mkdirSync(join(dir, "reviews"), { recursive: true }); writeFileSync(join(dir, "reviews", "open-findings.json"), JSON.stringify([{ severity: "medium", summary: "kept from the first round" }]));
    state.artifacts.pr = { path: oldPr, sha256: "p" }; state.artifacts.code_review = { path: oneRound, sha256: "r" }; });
  const fastFacts = readFileSync(fastPr.match(/in (\S+report-facts\.md)/)![1], "utf8");
  expect(fastFacts).toContain("https://github.com/example/repo/pull/7，建好或更新 PR 后填它的完整网址和这次推送后的短提交号");
  expect(fastFacts).not.toContain("0ldc0mm1");
  // Who read the final code is said, not only who took part.
  expect(fastFacts).toContain("完成审查的模型：codex、claude（只参与了第一轮，修复后的最终代码没有读）");
  expect(fastFacts).toContain("列出未修的问题：medium 1 个");
  expect(fastPr).toContain("add one entry for this change to the repository's changelog");
  // The Run's own problem note and fix go into the PR with it; they are not left behind in the worktree.
  expect(fastPr).toContain("The Run's own Spec and Plan (");
  expect(fastPr).toContain("are part of this work: commit them with the PR as they are, unchanged.");
  expect(fastPr).toContain("Say in the report that the project's documents (functional spec, design) were not updated in this mode");
  expect(prTask).not.toContain("add one entry for this change to the repository's changelog");
  expect(readFileSync(fastPr.match(/in (\S+report-facts\.md)/)![1], "utf8")).toContain("真实环境测试：本模式不执行");
  expect(prTask).toContain('Once the PR exists, write the delivery report too, in this same task, and list it in this hand-in as the artifact "delivery" beside "pr"');
  expect(prTask).toContain("Required output artifact keys: pr, delivery.");
  expect(prTask).toContain("only the first argument is used now");
  // The delivery report names every rework of the Run.
  const report = taskFor("report", state => { state.history = [{ at: "t", from: "docs_update", outcome: "code_changed", to: "unit_verify", details: { trigger: "code_changed.redo", reason: "only the first argument is used now" } }]; });
  expect(report).toContain('"trigger":"code_changed.redo"');
  expect(report).toContain("only the first argument is used now");
  const fix = taskFor("test_fix");
  expect(fix).toContain("substantive_logic_change");
  expect(fix).toContain("other_change");
  expect(fix).toContain("complete affected tests yourself");
  expect(fix).toContain("verify the failed and affected real-environment scenarios until they pass");
  expect(fix).toContain("runner never executes or reruns project tests");
  // A round with a recorded reach: the stages after it check that part afresh and carry the rest, saying so.
  const scoped = (stage: string) => taskFor(stage, (_, dir) => writeFileSync(join(dir, "scope.json"), JSON.stringify({ reason: "bug_fix", key: "k", acs: ["AC-2"],
    modules: ["cut"], docs: true, why: "only the cut rule", paths: ["src/cut.ts"], previous: { e2e_results: "/prev/e2e.md", docs_review: "/prev/dr.md" }, at: "t" })));
  const checker = scoped("e2e_verify");
  expect(checker).toContain("acceptance criteria AC-2, modules cut, files src/cut.ts");
  // The real-environment checker fixes reproduced product defects and retests in its session.
  expect(checker).toContain("Fix product defects you reproduce in this same QA task");
  // QA gives nothing away unless the workflow names someone for it, which the published one does not.
  expect(checker).not.toContain("the pieces you give away in this stage");
  expect(checker).not.toContain("may be given away");
  expect(checker).toContain("then recheck in the real environment");
  expect(checker).toContain("where those differ from the Spec, the user's words win");
  expect(checker).toContain("bugs they reported are checked against their words too, unless that would contradict the Spec: then ask");
  expect(checker).toContain("hand in once answered, and never report failed or unverified criteria as passed");
  // The criteria that need the real environment are verified there; the rest only name the R&D check that covers them,
  // and the session that wrote those tests does not audit them again.
  expect(checker).toContain("Those whose verification calls for the real environment");
  expect(checker).toContain("write one line naming the R&D check in unit_results that covers it");
  expect(checker).toContain("those tests are not audited again here, the code review that follows reads them");
  expect(checker).not.toContain("audit every applicable acceptance criterion");
  expect(checker).toContain("A Mock pass cannot prove a required real link");
  expect(checker).toContain("mark each as carried");
  expect(checker).toContain("check afresh any that did not pass there");
  // The test-fix worker gets the user's bug in their words, and knows advice given in testing is part of the fix.
  const loopFix = taskFor("test_fix", state => { state.bugs = [{ text: "设置页点连接没反应", actor: "o", channel: "conversation", requested_at: "t", requested_stage: "e2e_verify", applied_at: "2026-10-05T00:00:00Z" }]; state.test_loop = true; });
  expect(loopFix).toContain('These bugs were reported (by the user, in their own words, or by a failed PR check): ["设置页点连接没反应"]');
  expect(loopFix).toContain("not a requirement change");
  // The docs review covers only what changed in the documents since they last passed review.
  const docsTask = taskFor("docs_review", (_, dir) => {
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", dir, "-c", "user.name=T", "-c", "user.email=t@t", ...args]).stdout.toString().trim();
    git("init", "-q"); mkdirSync(join(dir, "docs")); writeFileSync(join(dir, ".gitignore"), "*\n!docs/\n!docs/**\n!.gitignore\n");
    writeFileSync(join(dir, "docs", "design.html"), "<p>a</p>\n"); writeFileSync(join(dir, "docs", "spec.html"), "<p>b</p>\n");
    git("add", "."); git("commit", "-qm", "reviewed");
    writeFileSync(join(dir, "docs-reviewed.json"), JSON.stringify({ tree: git("rev-parse", "HEAD^{tree}") }));
    writeFileSync(join(dir, "docs", "design.html"), "<p>a changed</p>\n");
    writeFileSync(join(dir, "scope.json"), JSON.stringify({ reason: "change", key: "k", acs: ["AC-2"], modules: [], docs: true, why: "w", paths: [], files: [], previous: {}, at: "t" }));
  });
  expect(docsTask).toContain("Review only what changed in them since:");
  // DR owns acceptance and may use the structural checker as evidence.
  expect(docsTask).toContain("You own document acceptance");
  expect(docsTask).not.toContain("The author revised the document after your previous review");
  // A review after a revision reads what the revision changed; the first review reads it all.
  const reread = taskFor("spec_review", state => { state.history = [{ at: "t", from: "spec_review", outcome: "revise", to: "spec" }]; });
  expect(reread).toContain("review what the revision changed and what it affects");
  expect(taskFor("spec_review", () => {})).not.toContain("The author revised the document");
  // The approved Spec is not reviewed there: a wish for another requirement is a suggestion for the user, not a send-back.
  expect(docsTask).toContain("do not send the work back to have the approved lines changed");
  // The code review covers the impact surface only, against the code of the last passing review.
  const surfaceTask = taskFor("code_review", (_, dir) => {
    for (const agent of ["codex", "claude"]) { mkdirSync(join(dir, ".shared-agent-skills", agent, "cross-model-review"), { recursive: true }); writeFileSync(join(dir, ".shared-agent-skills", agent, "cross-model-review", "SKILL.md"), "review\n"); }
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", dir, "-c", "user.name=T", "-c", "user.email=t@t", ...args]).stdout.toString().trim();
    git("init", "-q"); writeFileSync(join(dir, ".gitignore"), "*\n!*.ts\n!.gitignore\n"); writeFileSync(join(dir, "a.ts"), "a\n"); writeFileSync(join(dir, "b.ts"), "b\n"); writeFileSync(join(dir, "c.ts"), "c\n");
    git("add", ".gitignore", "a.ts", "b.ts", "c.ts"); git("commit", "-qm", "reviewed");
    const base = git("rev-parse", "HEAD^{tree}");
    writeFileSync(join(dir, "a.ts"), "a changed\n"); writeFileSync(join(dir, "c.ts"), "c changed but not named\n");
    writeFileSync(join(dir, "scope.json"), JSON.stringify({ reason: "bug_fix", key: "k", acs: ["AC-2"], modules: [], docs: true, why: "w", paths: ["a.ts"], files: ["a.ts", "b.ts"], base, previous: {}, at: "t" }));
    writeFileSync(join(dir, "base.txt"), base);
  });
  // The named surface, plus every code file changed since the reviewed code even if the reading missed it (c.ts).
  expect(surfaceTask).toContain("Review the whole change the PR will hold");
  expect(surfaceTask).toContain("Wait only for the task ID or child process returned by this launch");
  expect(surfaceTask).toContain("Never infer completion from a system-wide process-name search");
  expect(surfaceTask).toContain("The entire root docs/ directory is out of scope");
  expect(surfaceTask).not.toContain("The accepted review is");
  expect(taskFor("plan")).not.toContain("handoff top-level review_followup");
  expect(taskFor("e2e_verify")).not.toContain("handoff top-level review_followup");
  expect(surfaceTask).toContain("Record the Git tree before the first review");
  expect(surfaceTask).toContain("git diff <previous-reviewed-tree> <current-tree>");
  let carriedBase = "";
  const carriedSurfaceTask = taskFor("code_review", (state, dir) => {
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", dir, "-c", "user.name=T", "-c", "user.email=t@t", ...args]).stdout.toString().trim();
    git("init", "-q"); writeFileSync(join(dir, ".gitignore"), "*\n!*.ts\n!.gitignore\n");
    writeFileSync(join(dir, "a.ts"), "a\n"); writeFileSync(join(dir, "b.ts"), "b\n");
    git("add", ".gitignore", "a.ts", "b.ts"); git("commit", "-qm", "reviewed");
    const reviewedTree = git("rev-parse", "HEAD^{tree}"), forked = git("rev-parse", "HEAD");
    const evidence = join(dir, "prior-review.txt"); writeFileSync(evidence, "reviewed\n");
    const priorPath = join(dir, "prior-review.json");
    writeFileSync(priorPath, JSON.stringify({ review_tree: reviewedTree, blocking_count: 0,
      reviews: [{ path: evidence, sha256: fileSha(evidence) }] }));
    const historyIndex = state.history.length;
    state.history.push({ at: "t", from: "code_review", outcome: "pass", to: "e2e_verify" });
    state.artifacts.code_review = { path: priorPath, sha256: fileSha(priorPath) };
    state.accepted_code_review = { path: priorPath, sha256: fileSha(priorPath), tree: reviewedTree, history_index: historyIndex };
    writeFileSync(join(dir, "b.ts"), "main changed b\n"); git("add", "b.ts"); git("commit", "-qm", "main carry");
    const carriedTree = git("rev-parse", "HEAD^{tree}"), main = git("rev-parse", "HEAD");
    carriedBase = carriedTree;
    writeFileSync(join(dir, "a.ts"), "fix a\n");
    writeFileSync(join(dir, "auxiliary.ts"), "Agent excluded this from the impact surface\n");
    writeFileSync(join(dir, "verified-trees.json"), JSON.stringify({ review_tree: carriedTree }));
    writeFileSync(join(dir, "review-carry.json"), JSON.stringify([{ from: reviewedTree, to: carriedTree, forked, main }]));
    writeFileSync(join(dir, "scope.json"), JSON.stringify({ reason: "bug_fix", key: "fix", acs: ["AC-1"], modules: [],
      docs: false, why: "only a", paths: ["a.ts"], files: ["a.ts"], base: carriedTree,
      previous: { code_review: priorPath }, at: "t" }));
  });
  expect(carriedSurfaceTask).toContain("review this round's change and its impact surface: a.ts");
  expect(carriedSurfaceTask).toContain(`base_tree:"${carriedBase}"`);
  expect(checker).toContain("mark each fresh, failed or unverified in e2e_results");
  const legacySupplement = taskFor("e2e_verify", state => {
    state.artifacts.test_acceptance = { path: "/old-tr-supplement.json", sha256: "old-report-sha" };
    state.artifacts.tr_recovery_results = { path: "/old-recovery.json", sha256: "old-recovery-sha" };
    state.history = [{ at: "t", from: "test_acceptance", outcome: "supplement", to: "tr_recovery" },
      { at: "t2", from: "tr_recovery", outcome: "retired_done", to: "e2e_verify" }];
  });
  expect(legacySupplement).toContain("/old-tr-supplement.json");
  expect(legacySupplement).toContain("close applicable gaps through QA testing, repair and retest");
  expect(legacySupplement).toContain("Compare the owner's old recovery claims at /old-recovery.json");
  expect(taskFor("e2e_verify", state => { state.history = [{ at: "t", from: "docs_review", outcome: "sent_back",
    to: "e2e_verify", details: { reason: "复测邮件补交稿后协调者是否收到并继续处理" } }]; }))
    .toContain("复测邮件补交稿后协调者是否收到并继续处理");
  // Documents never reviewed before are written and reviewed whole.
  expect(taskFor("docs_update", (_, dir) => writeFileSync(join(dir, "scope.json"), JSON.stringify({ reason: "bug_fix", key: "k", acs: ["AC-2"],
    modules: [], docs: true, why: "w", paths: [], previous: {}, at: "t" })))).not.toContain("Update only the parts");
  expect(scoped("docs_update")).toContain("Update only the parts of the documents these touch");
  expect(taskFor("e2e_verify")).not.toContain("carry the results");
  const docs = taskFor("docs_update");
  expect(docs).toContain("Copy the accepted iteration Spec and Plan into the repository unchanged");
  expect(docs).toContain("CLAUDE.md");
  expect(docs).toContain("count as code");
  expect(docs).not.toContain("ensure the accepted iteration Spec and Plan are in the repository");
  const change = taskFor("change_proposal", (state, dir) => {
    writeFileSync(join(dir, "spec.md"), "REQ-1\n"); writeFileSync(join(dir, "plan.md"), "T1\n");
    state.changes = [{ text: "逗号也切", round: 1, applied_at: "2026-10-01T00:00:00Z" }];
    state.change_request = { round: 1, revision: 2, from: "implement", dir, spec: join(dir, "spec.md"), plan: join(dir, "plan.md") };
    state.history.push({ at: "t", from: "change_approval", outcome: "change_proposal_revised", to: "change_proposal",
      details: { revision: "2", reason: "提案错误需重写", archive: join(dir, "revisions", "1") } });
  });
  expect(change).toContain("提案错误需重写");
  expect(change).toContain("Previous proposal and drafts:");
  expect(change).toContain("not rejected by the user");
  expect(change).toContain("workflow-work-packages block");
  expect(change).toContain("only the work this change adds");
}, 300_000); // covers prompts for many stages and recovery contexts


test("a change proposal whose Plan copy has an unusable or unchanged work-package block goes back to its author", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-change-block-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  Bun.spawnSync(["git", "init", "-q", repo]);
  Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]);
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "r"]).exitCode).toBe(0);
  const block = (tasks: unknown[]) => "# Plan\n\n```workflow-work-packages\n" + JSON.stringify({ version: 1, integration_owner: "coordinator", tasks }) + "\n```\n";
  const old = block([{ id: "TASK-01", description: "a", depends_on: [], owned_paths: ["src/a"], validation: ["v"] }, { id: "TASK-02", description: "b", depends_on: [], owned_paths: ["src/b"], validation: ["v"] }]);
  const accepted = join(dir, "plan.md"), spec = join(dir, "spec.md"), changeDir = join(dir, "change", "1"); mkdirSync(changeDir, { recursive: true });
  writeFileSync(accepted, old); writeFileSync(spec, "REQ-1\n");
  const copy = join(changeDir, "plan.md"), specCopy = join(changeDir, "spec.md"); writeFileSync(specCopy, "REQ-1\nREQ-2\n");
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  state.stage = "change_proposal";
  state.artifacts.plan = { path: accepted, sha256: digest(accepted) }; state.artifacts.spec = { path: spec, sha256: digest(spec) };
  state.changes = [{ text: "加 REQ-2", round: 1, applied_at: "2026-10-01T00:00:00Z" }];
  state.change_request = { round: 1, from: "implement", dir: changeDir, spec: specCopy, plan: copy };
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: repo, poll_seconds: 1 }));
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh
if [ "$1 $2" = "orchestration task-list" ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_change","status":"completed","result":"{\\"outcome\\":\\"succeeded\\",\\"reportedBy\\":\\"term_writer\\"}"}]}}'; exit 0; fi
if [ "$1 $2" = "terminal close" ]; then echo '{"ok":true,"result":{"closed":1}}'; exit 0; fi
exit 99
`);
  chmodSync(fakeOrca, 0o755);
  const handIn = (plan: string) => {
    writeFileSync(copy, plan);
    const proposal = join(dir, "proposal.md"); writeFileSync(proposal, "## 给用户的摘要\n加一条\n");
    const handoff = join(dir, "handoff.json"); writeFileSync(handoff, JSON.stringify({ stage: "change_proposal", outcome: "done", artifacts: { change_proposal: proposal } }));
    writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "change_proposal", handoff, dispatch_receipt: join(dir, "receipt.json"),
      task: "task_change", terminal: "term_writer", phase: "dispatched", sent_at: new Date().toISOString() }));
    const r = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca, HOME: dir } });
    return r.stdout.toString() + r.stderr.toString();
  };
  // The accepted Plan's packages left as they were would run again.
  expect(handIn(old)).toContain("the revised Plan still holds the accepted Plan's workflow-work-packages block");
  // The same block only reformatted is still the same packages.
  const pretty = "# Plan\n\n```workflow-work-packages\n" + JSON.stringify(JSON.parse(old.match(/```workflow-work-packages\n([\s\S]*?)\n```/)![1]), null, 2) + "\n```\n";
  expect(handIn(pretty)).toContain("the revised Plan still holds the accepted Plan's workflow-work-packages block");
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("change_proposal");
  // A block that cannot be used is the author's to fix now, not after the user approved the change.
  expect(handIn(block([{ id: "TASK-03", description: "c", depends_on: [], owned_paths: ["src/*.ts"], validation: ["v"] }, { id: "TASK-04", description: "d", depends_on: [], owned_paths: ["src/d"], validation: ["v"] }])))
    .toContain("the revised Plan's workflow-work-packages block is not usable");
  // Without a block, one worker does the change: accepted.
  expect(handIn("# Plan\n\nT3 加 REQ-2\n")).toContain('"event":"accepted","stage":"change_proposal"');
});

test("QA owns its verification judgment and then follows the configured code-review route", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-skipped-review-code-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  const git = (...args: string[]) => { const r = Bun.spawnSync(["git", "-C", repo, ...args]); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
  git("init", "-q"); git("config", "user.name", "T"); git("config", "user.email", "t@example.test");
  writeFileSync(join(repo, "app.ts"), "export const value = 1;\n"); git("add", "."); git("commit", "-qm", "base");
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "e2e_verify";
  for (const name of ["spec", "plan"]) {
    const path = join(dir, `${name}.md`); writeFileSync(path, `${name} v1\n`);
    state.artifacts[name] = { path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
  }
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: repo, poll_seconds: 1 }));
  writeFileSync(join(dir, "verified-trees.json"), JSON.stringify({ unit_tree: git("rev-parse", "HEAD^{tree}") }));
  writeFileSync(join(repo, "app.ts"), "export const value = 2;\n");
  const evidence = join(dir, "e2e.md"); writeFileSync(evidence, "real case passed after repair\n");
  const handoff = join(dir, "handoff.json"); writeFileSync(handoff, JSON.stringify({ stage: "e2e_verify", outcome: "pass", artifacts: { e2e_results: evidence } }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "e2e_verify", handoff, dispatch_receipt: join(dir, "receipt.json"),
    task: "task_w", terminal: "term_w", phase: "dispatched", sent_at: new Date().toISOString() }));
  const fakeOrca = listingOrca(dir, [{ id: "task_w", status: "completed", result: JSON.stringify({ outcome: "succeeded", reportedBy: "term_w" }) }]);
  const result = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca } });
  expect(result.stdout.toString(), result.stderr.toString()).toContain('"event":"accepted","stage":"e2e_verify","outcome":"pass","next":"code_review"');
  expect(result.stdout.toString()).not.toContain("check_again");
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("code_review");
});



test("the agent records and can revise its impact judgment without a runner veto", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-fix-scope-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  const git = (...args: string[]) => { const r = Bun.spawnSync(["git", "-C", repo, ...args]); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
  git("init", "-q"); git("config", "user.name", "T"); git("config", "user.email", "t@example.test");
  writeFileSync(join(repo, "app.ts"), "export const a = 1;\n"); writeFileSync(join(repo, "caller.ts"), "import { a } from './app';\n"); git("add", "."); git("commit", "-qm", "reviewed");
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json"), base = JSON.parse(readFileSync(statePath, "utf8"));
  const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const spec = join(dir, "spec.md"); writeFileSync(spec, "REQ-1 cut\nAC-1 a period cuts\nAC-2 a comma cuts\n");
  const e2e = join(dir, "e2e.md"); writeFileSync(e2e, "AC-2 failed: comma did not cut\n");
  base.artifacts.spec = { path: spec, sha256: digest(spec) }; base.artifacts.e2e_results = { path: e2e, sha256: digest(e2e) };
  const ta = join(dir, "ta.md"); writeFileSync(ta, "supplement AC-2\n");
  base.artifacts.test_acceptance = { path: ta, sha256: digest(ta) };
  base.history = [...base.history, { at: "t", from: "test_acceptance", outcome: "supplement", to: "e2e_verify" }];
  const tree = git("rev-parse", "HEAD^{tree}");
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: repo, poll_seconds: 1 }));
  const fakeOrca = listingOrca(dir, [{ id: "task_w", status: "completed", result: JSON.stringify({ outcome: "succeeded", reportedBy: "term_w" }) }]);
  const handIn = (answer: object, verified: object = { unit_tree: tree, review_tree: tree }) => {
    writeFileSync(join(dir, "verified-trees.json"), JSON.stringify(verified));
    writeFileSync(statePath, JSON.stringify({ ...base, stage: "test_fix" }));
    const handoff = join(dir, "handoff.json"); writeFileSync(handoff, JSON.stringify({ stage: "test_fix", outcome: "substantive_logic_change", artifacts: { unit_results: workerVerificationFixture(dir, repo) } }));
    writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "test_fix", handoff, dispatch_receipt: join(dir, "receipt.json"), task: "task_w", terminal: "term_w", phase: "dispatched", sent_at: new Date().toISOString() }));
    const r = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca, ORCA_WORKFLOW_JUDGE_ANSWER: JSON.stringify(answer) } });
    return r.stdout.toString() + r.stderr.toString();
  };
  writeFileSync(join(repo, "app.ts"), "export const a = 1; // commas cut too\n");
  // An AC the Spec does not have is left out; what is left is the reach the next stages check afresh.
  expect(handIn({ acs: ["AC-2", "AC-9"], modules: ["app"], files: ["ghost.ts"], docs: false, reason: "a path that is not there" })).toContain('"event":"scope_recorded"');
  // Files absent from the current disk may be deleted paths; preserve the Agent's repository-relative declaration.
  expect(JSON.parse(readFileSync(join(dir, "scope.json"), "utf8")).files).toEqual(["ghost.ts"]);
  rmSync(join(dir, "scope.json"));
  expect(handIn({ acs: ["AC-2", "AC-9"], modules: ["app"], files: ["caller.ts"], docs: false, reason: "only the cut rule" })).toContain('"event":"scope_recorded","reason":"bug_fix","acs":["AC-2"]');
  // The Agent owns the impact surface; changed paths do not silently enlarge it.
  expect(JSON.parse(readFileSync(join(dir, "scope.json"), "utf8"))).toMatchObject({ files: ["caller.ts"], base: tree });
  // A deletion is still a valid Agent-selected review path; disk existence is not a semantic veto.
  rmSync(join(dir, "scope.json"));
  rmSync(join(repo, "caller.ts"));
  expect(handIn({ acs: ["AC-2"], modules: ["app"], files: ["caller.ts"], docs: false, reason: "deletion affects the caller contract" })).toContain('"event":"scope_recorded"');
  expect(JSON.parse(readFileSync(join(dir, "scope.json"), "utf8")).files).toEqual(["caller.ts"]);
  writeFileSync(join(repo, "caller.ts"), "import { a } from './app';\n");
  // A reading that names no files gives no narrowed review: the list stays empty and the code review covers it all.
  rmSync(join(dir, "scope.json"));
  expect(handIn({ acs: ["AC-2"], modules: ["app"], docs: false, reason: "no files named" })).toContain('"event":"scope_recorded"');
  expect(JSON.parse(readFileSync(join(dir, "scope.json"), "utf8")).files).toEqual([]);
  rmSync(join(dir, "scope.json"));
  expect(handIn({ acs: ["AC-2", "AC-9"], modules: ["app"], files: ["caller.ts"], docs: false, reason: "only the cut rule" })).toContain('"event":"scope_recorded"');
  const recorded = JSON.parse(readFileSync(join(dir, "scope.json"), "utf8"));
  expect(recorded).toMatchObject({ reason: "bug_fix", acs: ["AC-2"], docs: false, paths: ["app.ts"], previous: { e2e_results: e2e } });
  // An acceptance whose latest verdict was not a pass is no result to carry.
  expect(recorded.previous.test_acceptance).toBeUndefined();
  // A second fix in the same round adds its reach; what may be carried is the current state's, not the first round's.
  base.artifacts.e2e_results = { path: ta, sha256: digest(ta) };
  writeFileSync(join(repo, "app.ts"), "export const a = 1; // commas and semicolons cut too\n");
  expect(handIn({ acs: ["AC-1"], modules: ["app"], docs: false, reason: "the period rule too" })).toContain('"acs":["AC-2","AC-1"]');
  expect(JSON.parse(readFileSync(join(dir, "scope.json"), "utf8")).previous.e2e_results).toBe(ta);
  // After the unit tests, which record only their own version, the reviewed version comes from the newest passing
  // review report: a later fix is still read against it, not left out.
  mkdirSync(join(dir, "reviews"), { recursive: true });
  writeFileSync(join(dir, "reviews", "code-double-1.json"), JSON.stringify({ blocking_count: 0, review_tree: tree }));
  writeFileSync(join(repo, "other.ts"), "export const b = 2;\n");
  expect(handIn({ acs: ["AC-1"], modules: ["other"], docs: false, reason: "a third fix" }, { unit_tree: tree })).toContain('"event":"scope_recorded"');
  expect(JSON.parse(readFileSync(join(dir, "scope.json"), "utf8")).paths).toContain("other.ts");
  // With no reviewed version to compare with at all, the reach is dropped: the whole round.
  rmSync(join(dir, "reviews"), { recursive: true });
  expect(handIn({ acs: ["AC-1"], docs: false, reason: "x" }, { unit_tree: tree })).toContain("no reviewed version to compare the change with");
  expect(existsSync(join(dir, "scope.json"))).toBe(false);
  rmSync(join(repo, "other.ts"));
  // No narrower reading: the whole round, and the earlier reach is gone.
  expect(handIn({ all: true, reason: "touches everything" })).toContain('"event":"scope_whole_round"');
  expect(existsSync(join(dir, "scope.json"))).toBe(false);
  // The agent can revise its scope; a pending whole-round marker is not a higher authority.
  expect(existsSync(join(dir, "whole-round-pending.json"))).toBe(true);
  writeFileSync(join(repo, "app.ts"), "export const a = 1; // and colons\n");
  expect(handIn({ acs: ["AC-2"], docs: false, reason: "narrow again" })).toContain('"event":"scope_recorded"');
  expect(existsSync(join(dir, "scope.json"))).toBe(true);
  expect(existsSync(join(dir, "whole-round-pending.json"))).toBe(false);
  // Only a passing review report gives the reviewed version: a newer one that found problems is skipped.
  rmSync(join(dir, "whole-round-pending.json"), { force: true });
  const now = Bun.spawnSync(["bash", "-c", `cd '${repo}' && git add -A && git write-tree && git reset -q`]).stdout.toString().trim();
  mkdirSync(join(dir, "reviews"), { recursive: true });
  writeFileSync(join(dir, "reviews", "code-double-1.json"), JSON.stringify({ blocking_count: 0, review_tree: tree }));
  writeFileSync(join(dir, "reviews", "code-double-2.json"), JSON.stringify({ blocking_count: 1, review_tree: now }));
  expect(handIn({ acs: ["AC-2"], modules: ["app"], docs: false, reason: "against the passing review" }, { unit_tree: tree })).toContain('"event":"scope_recorded"');
  expect(JSON.parse(readFileSync(join(dir, "scope.json"), "utf8")).paths).toEqual(["app.ts"]);
}, 300_000); // repeated worker evidence and scope invocations




test("merge reads commit statuses as well as check runs, takes HAS_HOOKS as ready and uses a merge method the repository allows", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-merge-method-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "request"]).exitCode).toBe(0);
  const prPath = join(dir, "pr.json"), statePath = join(dir, "workflow-state.json");
  const pr = { url: "https://github.com/example/repo/pull/10", head_commit: "ac33fb823ba4becace60e1d96aac0f77ba43f2b9" };
  writeFileSync(prPath, JSON.stringify(pr));
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "merge_approval"; state.artifacts.pr = { path: prPath, sha256: createHash("sha256").update(readFileSync(prPath)).digest("hex") };
  writeFileSync(statePath, JSON.stringify(state));
  expect(Bun.spawnSync([process.execPath, ctl, "approve", "--run-dir", dir, "--channel", "conversation", "--decision", "workflow_merge_approved",
    "--actor", "owner", "--source-text", "同意合入", "--source-time", "2026-10-02T08:00:00Z"]).exitCode).toBe(0);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_test", worktree: dir, poll_seconds: 1 }));
  const merged = join(dir, "merged"), checks = join(dir, "checks.json");
  writeFileSync(join(dir, "gh"), `#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const a = process.argv.slice(2);
if (a[0] === "repo" && a[1] === "view") { console.log(JSON.stringify({ mergeCommitAllowed: false, squashMergeAllowed: true, rebaseMergeAllowed: true })); process.exit(0); }
if (a[1] === "merge") { writeFileSync(${JSON.stringify(merged)}, a.join(" ")); process.exit(0); }
const done = existsSync(${JSON.stringify(merged)});
console.log(JSON.stringify({ url: ${JSON.stringify(pr.url)}, headRefOid: ${JSON.stringify(pr.head_commit)}, state: done ? "MERGED" : "OPEN", mergeStateStatus: "HAS_HOOKS",
  statusCheckRollup: JSON.parse(readFileSync(${JSON.stringify(checks)}, "utf8")), mergeCommit: done ? { oid: "mergecommit" } : null }));
`);
  chmodSync(join(dir, "gh"), 0o755);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir };
  // A failed commit status (state, no conclusion) does not merge: it is fixed like a bug found in testing (the test
  // loop, then the PR again and a new merge approval), with the failed check named for the fix.
  writeFileSync(checks, JSON.stringify([{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }, { __typename: "StatusContext", context: "vercel", state: "FAILURE" }]));
  const approved = readFileSync(statePath, "utf8");
  const failing = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env });
  expect(failing.stdout.toString(), failing.stderr.toString()).toContain('"event":"ci_failed","checks":["vercel: FAILURE"]');
  expect(existsSync(merged)).toBe(false);
  const fixing = JSON.parse(readFileSync(statePath, "utf8"));
  expect(fixing).toMatchObject({ stage: "test_fix", route: "test_loop", recheck: { trigger: "ci_failed", stages: ["e2e_verify"], then: { after: "e2e_verify" } } });
  expect(fixing.artifacts.merge_approval).toBeUndefined();
  expect(fixing.bugs.at(-1)).toMatchObject({ channel: "ci", text: expect.stringContaining("vercel: FAILURE") });
  writeFileSync(statePath, approved);
  // A required check that failed makes GitHub call the PR BLOCKED: still a failed check to fix, not a stop.
  writeFileSync(join(dir, "gh"), readFileSync(join(dir, "gh"), "utf8").replace('mergeStateStatus: "HAS_HOOKS"', 'mergeStateStatus: "BLOCKED"'));
  const blocked = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env });
  expect(blocked.stdout.toString(), blocked.stderr.toString()).toContain('"event":"ci_failed"');
  writeFileSync(join(dir, "gh"), readFileSync(join(dir, "gh"), "utf8").replace('mergeStateStatus: "BLOCKED"', 'mergeStateStatus: "HAS_HOOKS"'));
  writeFileSync(statePath, approved);
  // Passed: merged with the method the repository allows.
  writeFileSync(checks, JSON.stringify([{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }, { __typename: "StatusContext", context: "vercel", state: "SUCCESS" }]));
  const passing = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env });
  expect(passing.exitCode, passing.stderr.toString()).toBe(0);
  expect(readFileSync(merged, "utf8")).toContain(`--squash --match-head-commit ${pr.head_commit}`);
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("complete");
}, 300_000);

test("a task with no result is nudged for its progress; three unanswered nudges stop the Run, an answered one keeps it going", async () => {
  const setup = (answers: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), "workflow-runner-nudge-"));
    const repo = join(dir, "repo"); mkdirSync(repo);
    Bun.spawnSync(["git", "init", "-q", repo]);
    Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]);
    const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
    expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "r"]).exitCode).toBe(0);
    const statePath = join(dir, "workflow-state.json");
    writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), stage: "code_review" }));
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: repo, poll_seconds: 1, worker_agent: "codex" }));
    writeFileSync(join(dir, "receipt.json"), JSON.stringify({ task: "task_review", dispatch: "ctx_review", terminal: "term_reviewer" }));
    writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "code_review", handoff: join(dir, "h.json"), dispatch_receipt: join(dir, "receipt.json"),
      task: "task_review", terminal: "term_reviewer", agent: "codex", model: "gpt-6.1-sol", phase: "dispatched", sent_at: new Date().toISOString() }));
    const sends = join(dir, "sends");
    // Orca's real form: a heartbeat's sender is the worker terminal, its Dispatch and phase sit in the JSON payload.
    const reply = answers ? `{"type":"heartbeat","from_handle":"term_reviewer","created_at":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'","payload":"{\\"taskId\\":\\"task_review\\",\\"dispatchId\\":\\"ctx_review\\",\\"phase\\":\\"nudge-reply: reviewing\\"}"}` : "";
    const fakeOrca = join(dir, "fake-orca");
    // The task never finishes; the worker either answers each nudge or stays silent.
    writeFileSync(fakeOrca, `#!/bin/sh
case "$1 $2" in
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_review","status":"dispatched"}]}}' ;;
  'orchestration check') echo '{"ok":true,"result":{"messages":[${reply}]}}' ;;
  'terminal show') if [ -n "${"$"}STALE" ]; then echo '{"ok":false,"error":{"code":"terminal_handle_stale"}}'; exit 1; fi
    echo '{"ok":true,"result":{"terminal":{"connected":'"${"$"}{CONNECTED:-true}"'}}}' ;;
  'orchestration dispatch-show') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_review","last_heartbeat_at":"'"${"$"}{LAST_BEAT:-2026-01-01T00:00:00Z}"'"}}}' ;;
  'terminal send') shift 2; printf '%s\\n' "$*" >> '${sends}'; case "$*" in *'--terminal term_c'*) if [ -n "${"$"}COORD_QUEUED" ]; then echo '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted"],"requestId":"request_coordinator"}}}}'; else echo '{"ok":true,"result":{"send":{"prompt":{"stages":["turn_started"]}}}}'; fi ;; *) if [ -n "${"$"}NO_REQUEST" ]; then echo '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted"]}}}}'; elif [ -n "${"$"}QUEUED" ]; then echo '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted"],"requestId":"request_nudge"}}}}'; else echo '{"ok":true,"result":{"send":{"prompt":{"stages":["turn_started"]}}}}'; fi ;; esac ;;
  'terminal read') if [ -n "${"$"}QUOTA" ]; then echo '{"ok":true,"result":{"terminal":{"tail":["⎿  You'"'"'ve hit your limit","❯"]}}}'; else echo '{"ok":true,"result":{"terminal":{"tail":["working…"]}}}'; fi ;;
  'terminal close') echo '{"ok":true,"result":{"close":{"ptyKilled":true}}}' ;;
  *) exit 99 ;;
esac
`);
    chmodSync(fakeOrca, 0o755);
    return { dir, sends, env: { ...process.env, ORCA_ADE_BIN: fakeOrca, HOME: dir, ORCA_WORKFLOW_NUDGE_MINUTES: "0", ORCA_WORKFLOW_NOTIFICATION_RETRY_MS: "20" } };
  };
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  // The fixed waits below give the runner time to do something it must not (exit); what it must do is waited for.
  const until = async (check: () => boolean) => { for (let i = 0; i < 1500 && !check(); i++) await Bun.sleep(20); expect(check()).toBe(true); };
  const readJson = (path: string) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; } };
  const sendLines = (path: string) => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
  // Silent: three nudges, then the coordinator is asked to look.
  const silent = setup(false);
  const stopped = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", silent.dir], { env: silent.env });
  expect(stopped.stdout.toString().match(/"event":"worker_nudged"/g)?.length, stopped.stderr.toString()).toBe(3);
  expect(stopped.stderr.toString()).toContain("the code_review worker has not answered 3 nudges for its progress");
  const sent = readFileSync(silent.sends, "utf8").trim().split("\n");
  expect(sent[0]).toContain("[workflow runner] The code_review task has had no result");
  expect(sent[0]).toContain(`--phase 'nudge-reply: {"active_work":[]}'`);
  expect(sent[0]).toContain("--dispatch-id ctx_review");
  expect(sent[0]).toContain("actual current work");
  expect(sent[0]).toContain("Never retry an unknown irreversible action");
  // A terminal can accept input while its agent is stuck in a foreground tool call. The retry must
  // address the same queued request; the runner reports non-delivery, not an unanswered nudge.
  const queued = setup(false);
  const queueRun = Bun.spawn([process.execPath, runner, "resume", "--run-dir", queued.dir], { env: { ...queued.env, QUEUED: "1", ORCA_WORKFLOW_QUEUED_NUDGE_SECONDS: "0" }, stdout: "pipe", stderr: "pipe" });
  await Bun.sleep(3000);
  expect(queueRun.exitCode).toBeNull();
  await until(() => readJson(join(queued.dir, "worker-watch.json"))?.task_review?.queued_nudge?.request_id === "request_nudge"
    && sendLines(queued.sends).length >= 3 && listNotifications(queued.dir).some(x => x.kind === "worker_escalation" && x.source?.terminal === "term_reviewer" && x.source?.task === "task_review"));
  const watch = JSON.parse(readFileSync(join(queued.dir, "worker-watch.json"), "utf8"));
  expect(watch.task_review.nudges).toBe(0);
  expect(watch.task_review.queued_nudge.request_id).toBe("request_nudge");
  const queuedSends = readFileSync(queued.sends, "utf8").trim().split("\n");
  expect(queuedSends.length).toBeGreaterThanOrEqual(3);
  expect(queuedSends[1]).toContain("--retry-request request_nudge");
  expect(queuedSends.some(line => line.includes("--terminal term_c") && line.includes("[workflow notification]"))).toBe(true);
  expect(listNotifications(queued.dir).find(x => x.kind === "worker_escalation")?.status).toBe("pending");
  queueRun.kill(); await queueRun.exited;
  const noRequest = setup(false);
  const legacy = Bun.spawn([process.execPath, runner, "resume", "--run-dir", noRequest.dir],
    { env: { ...noRequest.env, NO_REQUEST: "1", ORCA_WORKFLOW_QUEUED_NUDGE_SECONDS: "0" }, stdout: "pipe", stderr: "pipe" });
  await Bun.sleep(2000);
  expect(legacy.exitCode).toBeNull();
  await until(() => readJson(join(noRequest.dir, "worker-watch.json"))?.task_review?.queued_nudge !== undefined);
  expect(JSON.parse(readFileSync(join(noRequest.dir, "worker-watch.json"), "utf8")).task_review.queued_nudge.request_id).toBe("");
  expect(readFileSync(noRequest.sends, "utf8").split("\n").filter(line => line.includes("--terminal term_reviewer"))).toHaveLength(1);
  legacy.kill(); await legacy.exited;
  const alertConfig = JSON.parse(readFileSync(join(queued.dir, "runner.json"), "utf8"));
  writeFileSync(join(queued.dir, "runner.json"), JSON.stringify({ ...alertConfig, mail_to: "owner@example.test", mail_delay_seconds: 3600 }));
  const ageCoordinatorNotice = (dir: string) => {
    const notification = ensureNotification(dir, { run: "run_test", key: "worker-nudge:task_review:request_nudge", kind: "worker_escalation",
      coordinator: "term_c", body: "Worker progress request remains unconfirmed", source: { task: "task_review", request_id: "request_nudge", terminal: "term_reviewer", stage: "code_review" } });
    const folder = join(dir, "notifications"), path = join(folder, `${notification.id}.json`);
    // Seed an actual accepted pure-wake receipt, then age the durable attempt rather than the legacy summary.
    const aged = Date.now() - 6 * 60_000;
    writeFileSync(path, JSON.stringify({ ...notification, attempts: [], next_attempt_ms: 0 }));
    rmSync(join(folder, "wake-state.json"), { force: true });
    notifyNotification(dir, notification.id, { now: aged, send: () => ({ requestId: "request_coordinator", stages: ["input_accepted"] }) });
    return notification.id;
  };
  const queuedNoticeId = ageCoordinatorNotice(queued.dir);
  const queuedWatch = JSON.parse(readFileSync(join(queued.dir, "worker-watch.json"), "utf8"));
  queuedWatch.task_review.queued_nudge.notice = { notification_id: queuedNoticeId, text: "same coordinator notice", request_id: "request_coordinator", delivered: false, at: Date.now() - 6 * 60_000 };
  writeFileSync(join(queued.dir, "worker-watch.json"), JSON.stringify(queuedWatch));
  const escalated = Bun.spawn([process.execPath, runner, "resume", "--run-dir", queued.dir], { env: { ...queued.env, QUEUED: "1", COORD_QUEUED: "1", ORCA_WORKFLOW_QUEUED_NUDGE_SECONDS: "0" }, stdout: "pipe", stderr: "pipe" });
  await Bun.sleep(2000);
  expect(escalated.exitCode).toBeNull();
  await until(() => readFileSync(queued.sends, "utf8").includes("--retry-request request_coordinator")
    && existsSync(join(queued.dir, "mail")) && readdirSync(join(queued.dir, "mail")).some(name => name.startsWith("alert-") && name.endsWith(".json")));
  escalated.kill(); await escalated.exited;
  expect(readFileSync(queued.sends, "utf8")).toContain("--retry-request request_coordinator");
  expect(readdirSync(join(queued.dir, "mail")).some(name => name.startsWith("alert-") && name.endsWith(".json"))).toBe(true);
  const notified = setup(false);
  const notifiedConfig = JSON.parse(readFileSync(join(notified.dir, "runner.json"), "utf8"));
  writeFileSync(join(notified.dir, "runner.json"), JSON.stringify({ ...notifiedConfig, mail_to: "owner@example.test" }));
  const notifiedNoticeId = ageCoordinatorNotice(notified.dir);
  const notifiedWatch = { task_review: { since: Date.now() - 8 * 60_000, nudges: 0,
    queued_nudge: { request_id: "request_nudge", text: "same worker nudge", at: Date.now() - 7 * 60_000,
      notice: { notification_id: notifiedNoticeId, text: "coordinator notified", delivered: true, at: Date.now() - 6 * 60_000 } } } };
  writeFileSync(join(notified.dir, "worker-watch.json"), JSON.stringify(notifiedWatch));
  const stillStuck = Bun.spawn([process.execPath, runner, "resume", "--run-dir", notified.dir],
    { env: { ...notified.env, QUEUED: "1", ORCA_WORKFLOW_QUEUED_NUDGE_SECONDS: "0" }, stdout: "pipe", stderr: "pipe" });
  await Bun.sleep(1500);
  expect(stillStuck.exitCode).toBeNull();
  await until(() => existsSync(join(notified.dir, "mail")) && readdirSync(join(notified.dir, "mail")).some(name => name.startsWith("alert-") && name.endsWith(".json")));
  stillStuck.kill(); await stillStuck.exited;
  expect(readdirSync(join(notified.dir, "mail")).some(name => name.startsWith("alert-") && name.endsWith(".json"))).toBe(true);
  const recovered = setup(true);
  const recoveredRun = Bun.spawn([process.execPath, runner, "resume", "--run-dir", recovered.dir], { env: { ...recovered.env, QUEUED: "1", ORCA_WORKFLOW_QUEUED_NUDGE_SECONDS: "0" }, stdout: "pipe", stderr: "pipe" });
  let recoveredOut = "";
  const recoveredReading = (async () => { const decoder = new TextDecoder(); for await (const chunk of recoveredRun.stdout) recoveredOut += decoder.decode(chunk, { stream: true }); })();
  await Bun.sleep(4000);
  expect(recoveredRun.exitCode).toBeNull();
  await until(() => recoveredOut.includes('"event":"worker_nudge_recovered"'));
  recoveredRun.kill(); await recoveredRun.exited; await recoveredReading;
  expect(recoveredOut).toContain('"event":"worker_nudge_recovered"');
  // A quoted quota line is only a hint: a successful probe of the actual provider keeps this worker.
  const quotedQuota = setup(false), probe = join(quotedQuota.dir, "probe.py");
  writeFileSync(probe, `#!/usr/bin/env python3\nimport json,re,sys,os\ntext=sys.stdin.read()\nif os.environ.get('PROBE_LIMIT'):\n print("You've hit your limit",file=sys.stderr); sys.exit(1)\nnonce=re.search(r'"nonce"\\s*:\\s*"([^"]+)"',text).group(1)\nout=sys.argv[sys.argv.index('-o')+1]\nopen(out,'w').write(json.dumps({'available':True,'nonce':nonce}))\n`); chmodSync(probe, 0o755);
  const available = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", quotedQuota.dir],
    { env: { ...quotedQuota.env, QUOTA: "1", ORCA_WORKFLOW_JUDGE_CODEX_BIN: probe, ORCA_WORKFLOW_QUOTA_FILE: join(quotedQuota.dir, "quota.json") } });
  expect(available.stdout.toString()).not.toContain('"event":"agent_out_of_quota"');
  expect(available.stdout.toString()).toContain('"event":"worker_nudged"');
  const legacyQuota = setup(false), legacyPendingPath = join(legacyQuota.dir, "runner-pending.json");
  const legacyPending = JSON.parse(readFileSync(legacyPendingPath, "utf8"));
  delete legacyPending.agent; delete legacyPending.model;
  writeFileSync(legacyPendingPath, JSON.stringify(legacyPending));
  const unproven = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", legacyQuota.dir],
    { env: { ...legacyQuota.env, QUOTA: "1", PROBE_LIMIT: "1", ORCA_WORKFLOW_JUDGE_CODEX_BIN: probe,
      ORCA_WORKFLOW_QUOTA_FILE: join(legacyQuota.dir, "quota.json") } });
  expect(unproven.stdout.toString()).not.toContain('"event":"agent_out_of_quota"');
  expect(existsSync(join(legacyQuota.dir, "terminal-cleanup", "task_review.json"))).toBe(false);
  const receiptModelCase = (explicitDefault: boolean) => {
    const fixture = setup(false), config = JSON.parse(readFileSync(join(fixture.dir, "runner.json"), "utf8"));
    const receiptPath = protectedReceipt(fixture.dir, "original-receipt.json", "term_reviewer", "task_review", "codex", config.worktree);
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    receipt.dispatch = "ctx_review";
    if (explicitDefault) receipt.model = null;
    writeFileSync(receiptPath, JSON.stringify(receipt));
    const pendingPath = join(fixture.dir, "runner-pending.json"), pending = JSON.parse(readFileSync(pendingPath, "utf8"));
    pending.dispatch_receipt = receiptPath; delete pending.model;
    writeFileSync(pendingPath, JSON.stringify(pending));
    const fakePath = join(fixture.dir, "fake-orca");
    writeFileSync(fakePath, readFileSync(fakePath, "utf8").replace(
      `echo '{"ok":true,"result":{"terminal":{"connected":'"${"$"}{CONNECTED:-true}"'}}}' ;;`,
      `echo '{"ok":true,"result":{"terminal":{"handle":"term_reviewer","connected":true,"writable":true,"agentIdentity":"codex","worktreePath":"${config.worktree}","ptyId":"pty","incarnationId":"launch1"}}}' ;;`));
    const probePath = join(fixture.dir, "probe.py"); writeFileSync(probePath, readFileSync(probe, "utf8")); chmodSync(probePath, 0o755);
    const result = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", fixture.dir],
      { env: { ...fixture.env, QUOTA: "1", PROBE_LIMIT: "1", ORCA_WORKFLOW_JUDGE_CODEX_BIN: probePath,
        ORCA_WORKFLOW_QUOTA_FILE: join(fixture.dir, "quota.json") } });
    return { fixture, result };
  };
  const oldUnknownModel = receiptModelCase(false);
  expect(oldUnknownModel.result.stdout.toString()).not.toContain('"event":"agent_out_of_quota"');
  const explicitDefaultModel = receiptModelCase(true);
  expect(explicitDefaultModel.result.stdout.toString(), explicitDefaultModel.result.stderr.toString()).toContain('"event":"agent_out_of_quota"');
  expect(existsSync(join(explicitDefaultModel.fixture.dir, "terminal-cleanup", "task_review.json"))).toBe(true);
  const actualQuota = setup(false), actualProbe = join(actualQuota.dir, "probe.py");
  writeFileSync(actualProbe, readFileSync(probe, "utf8")); chmodSync(actualProbe, 0o755);
  const reviewFixture=join(actualQuota.dir,".shared-agent-skills","claude","cross-model-review");
  mkdirSync(reviewFixture,{recursive:true});writeFileSync(join(reviewFixture,"SKILL.md"),"# Isolated review skill fixture\n");
  const originalReceipt=join(actualQuota.dir,"receipt.json");
  writeFileSync(originalReceipt,JSON.stringify({...JSON.parse(readFileSync(originalReceipt,"utf8")),run:"run_test"}));
  mkdirSync(join(actualQuota.dir,"coordinator-questions"));
  writeFileSync(join(actualQuota.dir,"coordinator-questions","aa12.json"),JSON.stringify({id:"aa12",run_id:"run_test",stage:"code_review",status:"answered",text:"第一方案还是第二方案？",answer_text:"按第二方案",answer_receipt:"receipt-proof",waiting_workers:[{task:"task_review",dispatch:"ctx_review",terminal:"term_reviewer"}]}));
  writeFileSync(join(actualQuota.dir,"h.json"),JSON.stringify({outcome:"pass",user_answer_receipts:["receipt-proof"]})); // applied context must survive even when the old Task did not finish
  const switched = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", actualQuota.dir],
    { env: { ...actualQuota.env, QUOTA: "1", PROBE_LIMIT: "1", ORCA_WORKFLOW_JUDGE_CODEX_BIN: actualProbe, ORCA_WORKFLOW_QUOTA_FILE: join(actualQuota.dir, "quota.json") } });
  expect(switched.stdout.toString(), switched.stderr.toString()).toContain('"event":"agent_out_of_quota"');
  expect(JSON.parse(readFileSync(join(actualQuota.dir,"late-answers.json"),"utf8"))).toContainEqual({stage:"code_review",question:"coordinator-user:aa12: 第一方案还是第二方案？",answer:"按第二方案"});
  const resumedBriefs=readdirSync(join(actualQuota.dir,"tasks")).map(file=>readFileSync(join(actualQuota.dir,"tasks",file),"utf8"));
  expect(resumedBriefs.some(text=>text.includes("第一方案还是第二方案？")&&text.includes("按第二方案")),switched.stdout.toString()+switched.stderr.toString()).toBe(true);
  expect(switched.stdout.toString()).toContain('"event":"agent_fallback","stage":"code_review","agent":"claude"');
  expect(JSON.parse(readFileSync(join(actualQuota.dir, "quota.json"), "utf8")).codex.reason).toContain("You've hit your limit");
  expect(existsSync(join(actualQuota.dir, "terminal-cleanup", "task_review.json"))).toBe(true);
  const crashedQuota = setup(false), crashProbe = join(crashedQuota.dir, "probe.py"), closed = join(crashedQuota.dir, "closed");
  writeFileSync(crashProbe, readFileSync(probe, "utf8")); chmodSync(crashProbe, 0o755);
  const originalOrca = readFileSync(join(crashedQuota.dir, "fake-orca"), "utf8");
  writeFileSync(join(crashedQuota.dir, "fake-orca"), originalOrca.replace(
    `'terminal close') echo '{"ok":true,"result":{"close":{"ptyKilled":true}}}' ;;`,
    `'terminal close') echo close >> '${closed}'; kill -9 "$PPID"; echo '{"ok":true,"result":{"close":{"ptyKilled":true}}}' ;;`));
  const quotaEnv = { ...crashedQuota.env, QUOTA: "1", PROBE_LIMIT: "1", ORCA_WORKFLOW_JUDGE_CODEX_BIN: crashProbe,
    ORCA_WORKFLOW_QUOTA_FILE: join(crashedQuota.dir, "quota.json") };
  const interrupted = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", crashedQuota.dir], { env: quotaEnv });
  expect(interrupted.exitCode).not.toBe(0);
  expect(existsSync(closed)).toBe(true);
  expect(existsSync(join(crashedQuota.dir, "quota-switches"))).toBe(true);
  const stalePid = JSON.parse(readFileSync(join(crashedQuota.dir, "runner.lock", "owner.json"), "utf8")).pid;
  expect(Bun.spawnSync([process.execPath, runner, "unlock-stale", "--run-dir", crashedQuota.dir, "--expected-pid", String(stalePid)]).exitCode).toBe(0);
  writeFileSync(join(crashedQuota.dir, "fake-orca"), originalOrca.replace(
    `'terminal close') echo '{"ok":true,"result":{"close":{"ptyKilled":true}}}' ;;`,
    `'terminal close') echo duplicate >> '${closed}'; echo '{"ok":true,"result":{"close":{"ptyKilled":true}}}' ;;`));
  const resumedQuota = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", crashedQuota.dir], { env: { ...quotaEnv, CONNECTED: "false" } });
  expect(resumedQuota.stdout.toString(), resumedQuota.stderr.toString()).toContain('"event":"agent_out_of_quota"');
  expect(JSON.parse(readFileSync(join(crashedQuota.dir, "runner-pending.json"), "utf8"))).toMatchObject({ accepted: true, quota_switch: "task_review" });
  expect(readFileSync(closed, "utf8").trim()).toBe("close");
  // A worker that is only slow is nudged as before.
  expect(stopped.stdout.toString()).not.toContain("agent_out_of_quota");
  // A worker whose terminal stays closed is reported without waiting for nudges, even while a background
  // loop keeps its heartbeat going (here a heartbeat right now).
  const gone = setup(false);
  const goneRun = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", gone.dir], { env: { ...gone.env, CONNECTED: "false", LAST_BEAT: new Date().toISOString(), ORCA_WORKFLOW_GONE_MINUTES: "0" } });
  expect(goneRun.stderr.toString()).toContain("the code_review worker's terminal term_reviewer has been closed");
  expect(goneRun.stdout.toString()).not.toContain("worker_nudged");
  // The coordinator closed the silent worker's terminal: the review is redone, no second worker beside the first.
  // A stale handle (after an Orca restart the live terminal gets a new one) is not taken as closed: no redo
  // beside a worker that may still run — answered at once, not retried — until the coordinator confirms none is.
  const stale = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", gone.dir, "--redo-reason", "the reviewer's terminal died"], { env: { ...gone.env, STALE: "1", ORCA_WORKFLOW_RETRY_WAITS_MS: "60000" } });
  expect(stale.stderr.toString()).toContain("is still working");
  const redo = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", gone.dir, "--redo-reason", "looked in Orca: no reviewer is running", "--confirm-no-worker"], { env: { ...gone.env, STALE: "1" } });
  expect(redo.stdout.toString(), redo.stderr.toString()).toContain('"event":"handoff_sent_back","stage":"code_review","task":"task_review","by":"coordinator"');
  // Orca does not know the terminal any more (stale after a restart) and nudges cannot be sent: reported as
  // unreachable, with the way on for the coordinator.
  const lost = setup(false);
  writeFileSync(join(lost.dir, "fake-orca"), readFileSync(join(lost.dir, "fake-orca"), "utf8").replace("'terminal send') shift 2;", "'terminal send') exit 1; shift 2;"));
  const lostRun = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", lost.dir], { env: { ...lost.env, STALE: "1", ORCA_WORKFLOW_GONE_MINUTES: "0", ORCA_WORKFLOW_TERMINAL_CHECK_SECONDS: "0" } });
  expect(lostRun.stderr.toString()).toContain("the code_review worker cannot be reached");
  expect(lostRun.stderr.toString()).toContain("--confirm-no-worker");
  // A terminal closed for less than the ten minutes is not taken as gone.
  const blip = setup(false);
  const blipRun = Bun.spawn([process.execPath, runner, "resume", "--run-dir", blip.dir], { env: { ...blip.env, CONNECTED: "false", LAST_BEAT: new Date().toISOString(), ORCA_WORKFLOW_NUDGE_MINUTES: "60" }, stdout: "pipe", stderr: "pipe" });
  await Bun.sleep(4000);
  expect(blipRun.exitCode).toBeNull();
  blipRun.kill(); await blipRun.exited;
  // The coordinator looked and resumes: the count starts again (a nudge before any stop).
  const again = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", silent.dir], { env: silent.env });
  expect(again.stdout.toString().match(/"event":"worker_nudged"/g)?.length).toBe(3);
  // Answering: the nudges go on (it is still working) but the Run never stops.
  const answering = setup(true);
  const child = Bun.spawn([process.execPath, runner, "resume", "--run-dir", answering.dir], { env: answering.env, stdout: "pipe", stderr: "pipe" });
  await Bun.sleep(8000);
  expect(child.exitCode).toBeNull();
  await until(() => sendLines(answering.sends).length > 3);
  child.kill(); await child.exited;
  expect(readFileSync(answering.sends, "utf8").trim().split("\n").length).toBeGreaterThan(3);
}, 300_000);

test("on resume, a work package the nudges stopped whose terminal is still open is waited for again", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-nudged-package-"));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "r", stage: "implement", repo_path: dir, artifacts: {} }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: dir, poll_seconds: 1 }));
  writeFileSync(join(dir, "parallel-implementation.json"), JSON.stringify({ plan_sha256: "x", baseline_dirty: {}, packages: {
    "TASK-01": { id: "TASK-01", phase: "failed", failure: "[nudges] the implement TASK-01 worker has not answered 3 nudges", task: "task_a", terminal: "term_open" },
    "TASK-02": { id: "TASK-02", phase: "failed", failure: "[nudges] the implement TASK-02 worker's terminal term_closed has been closed", task: "task_b", terminal: "term_closed" },
    "TASK-03": { id: "TASK-03", phase: "failed", failure: "Orca task task_c ended failed", task: "task_c", terminal: "term_other" } } }));
  const fakeOrca = join(dir, "fake-orca");
  writeFileSync(fakeOrca, `#!/bin/sh
if [ "$1 $2" = "terminal show" ]; then case "$*" in *term_closed*) echo '{"ok":true,"result":{"terminal":{"connected":false}}}' ;; *) echo '{"ok":true,"result":{"terminal":{"connected":true}}}' ;; esac; exit 0; fi
exit 99
`);
  chmodSync(fakeOrca, 0o755);
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca, HOME: dir } });
  expect(result.stdout.toString()).toContain('"event":"package_resumed","package":"TASK-01"');
  const packages = JSON.parse(readFileSync(join(dir, "parallel-implementation.json"), "utf8")).packages;
  expect(packages["TASK-01"].phase).toBe("dispatched"); // still open: the coordinator looked, it is waited for
  expect(packages["TASK-02"].phase).toBe("failed");     // its terminal is gone
  expect(packages["TASK-03"].phase).toBe("failed");     // stopped for another reason
});

function qaRecheckEvidenceCase(kind: "normal" | "invalid" | "skipped" | "omit_cr" | "omit_cr_invalid" | "omit_cr_limit" | "limit" | "one_reading" | "reach_missing") {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-qa-recheck-evidence-")), repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => { const r = Bun.spawnSync(["git", "-C", repo, ...args]); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
  git("init", "-q"); git("config", "user.name", "T"); git("config", "user.email", "t@example.test");
  writeFileSync(join(repo, "app.ts"), "export const a = 1;\n"); const docsArtifacts = docsFixture(repo); git("add", "."); git("commit", "-qm", "reviewed");
  // Code changed after its review is settled where no review follows: at the docs stage, or at QA in a mode without the code review.
  const stage = kind.startsWith("omit_cr") ? "e2e_verify" : "docs_update";
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "r"]).exitCode).toBe(0);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: repo, poll_seconds: 1 }));
  const old = recordWorkerFixture(dir, repo), oldCopy = join(dir, "old-worker-unit.json"); cpSync(old, oldCopy);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = stage;
  if (kind === "omit_cr" || kind === "omit_cr_invalid" || kind === "omit_cr_limit") state.development_profile = { omit_stages: ["code_review"] };
  state.artifacts.unit_results = { path: oldCopy, sha256: createHash("sha256").update(readFileSync(oldCopy)).digest("hex") };
  {
    const spec = join(dir, "spec.md"); writeFileSync(spec, "REQ-1\nAC-1\n");
    state.artifacts.spec = { path: spec, sha256: createHash("sha256").update(readFileSync(spec)).digest("hex") };
    state.artifacts.plan = { ...state.artifacts.spec };
    state.artifacts.implementation = { ...state.artifacts.spec };
  }
  const baseTree = git("rev-parse", "HEAD^{tree}");
  if (kind === "skipped") state.history.push({ from: "code_review", outcome: "skipped", details: { skip_tree: baseTree } });
  if (kind === "limit") state.history.push(...Array.from({ length: 3 }, () => ({ from: stage, outcome: "code_changed", details: { trigger: "code_changed.redo" } })));
  if (kind === "omit_cr_limit") state.history.push(...Array.from({ length: 3 }, () => ({ from: "e2e_verify", outcome: "sent_back", details: { reason: "the code changed after the unit tests passed at e2e_verify" } })));
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "verified-trees.json"), JSON.stringify({ review_tree: baseTree, unit_tree: baseTree, unit_evidence: oldCopy }));
  writeFileSync(join(repo, "app.ts"), "export const a = 1; // QA regression\n");
  const current = workerVerificationFixture(dir, repo), currentTree = JSON.parse(readFileSync(current, "utf8")).tree_sha256;
  if (kind === "invalid" || kind === "omit_cr_invalid" || kind === "omit_cr_limit") writeFileSync(current, JSON.stringify({ ...JSON.parse(readFileSync(current, "utf8")), tree_sha256: baseTree }));
  const e2e = join(dir, "e2e.md"); writeFileSync(e2e, "QA passed\n");
  const handoff = join(dir, "handoff.json"); writeFileSync(handoff, JSON.stringify(stage === "e2e_verify"
    ? { stage, outcome: "pass", artifacts: { e2e_results: e2e, unit_results: current } }
    : { stage, outcome: "done", artifacts: { ...docsArtifacts, unit_results: current } }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage, handoff,
    dispatch_receipt: protectedReceipt(dir, "receipt.json", "term_w", "task_w", "codex", repo),
    task: "task_w", terminal: "term_w", phase: "dispatched", sent_at: new Date().toISOString() }));
  const fake = listingOrca(dir, [{ id: "task_w", run_id: "run_test", status: "completed",
    result: JSON.stringify({ outcome: "succeeded", reportedBy: "term_w" }) }]);
  const r = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake,
    ORCA_WORKFLOW_FAKE_DISPOSITION: "redo", ORCA_WORKFLOW_FAKE_PROMPT_LOG: join(dir, "prompts.log"),
    ...(kind === "one_reading" ? { ORCA_WORKFLOW_FAKE_REACH: '{"acs":["AC-1"],"modules":["app"],"files":["app.ts"],"docs":false,"reason":"reached with the decision"}' }
      : kind === "reach_missing" ? {} : { ORCA_WORKFLOW_JUDGE_ANSWER: kind === "normal"
      ? '{"acs":["AC-1"],"modules":[],"files":["app.ts"],"docs":false,"reason":"test","read":["app.ts"]}'
      : '{"acs":[],"modules":[],"files":["app.ts"],"docs":false,"reason":"test"}' }) } });
  const output = r.stdout.toString() + r.stderr.toString();
  return { dir, statePath, current, currentTree, oldCopy, baseTree, handoff, output };
}

for (const kind of ["normal", "skipped", "one_reading", "reach_missing", "limit"] as const) test(`document handoff ${kind} never re-enters tests or CR`, () => {
  const { statePath, output } = qaRecheckEvidenceCase(kind);
  expect(output).toContain('"event":"accepted","stage":"docs_update"');
  expect(output).not.toContain('"event":"check_again"');
  expect(output).not.toContain("unreviewed_code_disposition");
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("docs_review");
});
for (const kind of ["invalid", "omit_cr_invalid", "omit_cr_limit"] as const) test(`invalid reported evidence ${kind} is returned to its author without inventing a rerun`, () => {
  const { statePath, oldCopy, output } = qaRecheckEvidenceCase(kind);
  expect(output).toContain("verification applicability must bind");
  expect(output).not.toContain('"event":"check_again"');
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  expect(state.stage).toBe(kind === "invalid" ? "docs_update" : "e2e_verify");
  expect(state.artifacts.unit_results.path).toBe(oldCopy);
});
test("QA without CR consumes the author's applicable evidence and continues", () => {
  const { statePath, current, output } = qaRecheckEvidenceCase("omit_cr");
  expect(output).toContain('"event":"accepted","stage":"e2e_verify"');
  expect(output).not.toContain('"event":"check_again"');
  expect(JSON.parse(readFileSync(statePath, "utf8")).artifacts.unit_results.path).toBe(current);
});

test("planning workers look things up in parallel and write alone; developing workers develop in parallel and integrate themselves", () => {
  const taskFor = (stage: string) => {
    const dir = mkdtempSync(join(tmpdir(), `workflow-runner-parallel-brief-${stage}-`));
    const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
    expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "r"]).exitCode).toBe(0);
    if (stage === "implement") fixtureOrigin(dir);
    const statePath = join(dir, "workflow-state.json");
    const plan = join(dir, "plan.md"); writeFileSync(plan, "plan\n");
    const entry = { path: plan, sha256: createHash("sha256").update("plan\n").digest("hex") };
    writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), stage, repo_path: dir,
      artifacts: { spec: entry, plan: entry, approval: { ...entry, binds: { spec: entry.sha256, plan: entry.sha256 } } } }));
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: dir, poll_seconds: 1, worker_agent: "claude" }));
    const fake = join(dir, "fake-orca"); writeFileSync(fake, "#!/bin/sh\nexit 99\n"); chmodSync(fake, 0o755);
    Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake, HOME: dir } });
    const [file] = readdirSync(join(dir, "tasks"));
    return readFileSync(join(dir, "tasks", file), "utf8");
  };
  const plan = taskFor("plan");
  expect(plan).toContain("Investigate in parallel, write alone");
  expect(plan).toContain("dispatching-parallel-agents");
  expect(plan).not.toContain("Develop in parallel");
  expect(plan).toContain("do not cut a package that holds only a small change");
  const implement = taskFor("implement");
  expect(implement).toContain("Develop in parallel, integrate yourself");
  expect(implement).toContain("subagent-driven-development");
  // The developer is told why not to run the tests after every small change, and passes it on; when to run them is not fixed.
  expect(implement).toContain("Running the unit tests after every small change takes a lot of time");
  expect(implement).toContain("how often to run the tests is theirs to plan");
  expect(implement).not.toContain("before you hand in");
  expect(plan).not.toContain("Running the unit tests after every small change");
});

test("documents get a fresh review even when their content is unchanged", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-docs-skip-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  const git = (...args: string[]) => { const r = Bun.spawnSync(["git", "-C", repo, ...args]); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
  git("init", "-q"); git("config", "user.name", "T"); git("config", "user.email", "t@example.test");
  writeFileSync(join(repo, "app.ts"), "export const a = 1;\n"); git("add", "."); git("commit", "-qm", "base");
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const file = (name: string, body: string) => { const path = join(dir, name); writeFileSync(path, body); return path; };
  for (const [key, path] of Object.entries({ spec: file("spec.md", "REQ-1\n"), plan: file("plan.md", "T1\n"), implementation: file("impl.md", "i"), test_acceptance: file("ta.md", "pass") })) state.artifacts[key] = { path, sha256: digest(path) };
  // The project documents, filled in from the templates so they pass the structure check.
  const templates = resolve(import.meta.dir, "../templates");
  const fill = (name: string) => readFileSync(join(templates, name), "utf8").replace(/\{\{模块英文名\}\}/g, "example")
    .replace(/\{\{YYYY-MM-DD\}\}/g, "2026-09-29").replace(/href="\{\{[^}]*\}\}"/g, 'href="iterations/spec.md"').replace(/\{\{[^}]*\}\}/g, "已核实的内容");
  mkdirSync(join(repo, "docs", "iterations"), { recursive: true }); cpSync(join(templates, "assets"), join(repo, "docs", "assets"), { recursive: true });
  writeFileSync(join(repo, "docs", "iterations", "spec.md"), "# spec\n");
  const docs = { functional_spec: join(repo, "docs", "functional-spec.html"), project_design: join(repo, "docs", "design.html"), related_docs: join(repo, "docs", "iterations", "spec.md"), changelog: join(repo, "CHANGELOG.md") };
  writeFileSync(docs.functional_spec, fill("project-functional-spec.html")); writeFileSync(docs.project_design, fill("project-design.html")); writeFileSync(docs.changelog, "- done\n");
  // A docs review that passed on these documents, as the controller records it.
  for (const [key, path] of Object.entries(docs)) state.artifacts[key] = { path, sha256: digest(path) };
  const review = file("docs-review.md", "pass");
  state.reviews = { docs_review: [{ path: review, sha256: digest(review), reviewer: "term_r", binds: Object.fromEntries(Object.entries(docs).map(([key, path]) => [key, digest(path)])) }] };
  state.artifacts.docs_review = state.reviews.docs_review[0];
  state.history = [{ at: "2026-10-01T00:00:00.000Z", from: "docs_review", outcome: "pass", to: "create_pr" }, { at: "2026-10-02T00:00:00.000Z", from: "test_acceptance", outcome: "pass", to: "docs_update" }];
  state.stage = "docs_update";
  writeFileSync(statePath, JSON.stringify(state));
  const tree = Bun.spawnSync(["bash", "-c", `cd '${repo}' && git add -A && git write-tree && git reset -q`]).stdout.toString().trim();
  writeFileSync(join(dir, "verified-trees.json"), JSON.stringify({ unit_tree: tree, review_tree: tree, docs_tree: tree }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: repo, poll_seconds: 1 }));
  const fakeOrca = listingOrca(dir, [{ id: "task_d", status: "completed", result: JSON.stringify({ outcome: "succeeded", reportedBy: "term_d" }) }]);
  const handIn = () => {
    const handoff = file("handoff.json", JSON.stringify({ stage: "docs_update", outcome: "done", artifacts: docs }));
    writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "docs_update", handoff, dispatch_receipt: join(dir, "receipt.json"), task: "task_d", terminal: "term_d", phase: "dispatched", sent_at: new Date().toISOString() }));
    const r = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca, HOME: dir } });
    return r.stdout.toString() + r.stderr.toString();
  };
  // Only once this round's docs stage handed the documents in: not on the coordinator's say-so before that.
  const early = Bun.spawnSync([process.execPath, ctl, "carry-docs", "--run-dir", dir, "--unchanged", "--reason", "x"]);
  expect(early.stderr.toString()).toContain("no user authorization to skip docs_review");
  // A change the user asked to land since the documents passed review keeps them from being carried: they must record it.
  const pendingLanded = JSON.parse(readFileSync(statePath, "utf8"));
  writeFileSync(statePath, JSON.stringify({ ...pendingLanded, bugs: [{ kind: "change", text: "加一行示例", actor: "o", channel: "conversation", requested_at: "t", requested_stage: "e2e_verify", applied_at: "2026-10-06T00:00:00.000Z" }] }));
  writeFileSync(join(dir, "verified-trees.json"), JSON.stringify({ unit_tree: tree, review_tree: tree, docs_tree: tree, docs_at: "2026-10-05T00:00:00.000Z" }));
  expect(handIn()).not.toContain("docs_review_skipped");
  writeFileSync(statePath, JSON.stringify(pendingLanded));
  writeFileSync(join(dir, "verified-trees.json"), JSON.stringify({ unit_tree: tree, review_tree: tree, docs_tree: tree }));
  // The docs stage changed nothing: a fresh review is still required.
  const unchanged = handIn();
  expect(unchanged).not.toContain('"event":"docs_review_skipped"');
  expect(unchanged).toContain('"event":"accepted","stage":"docs_update","outcome":"done","next":"docs_review"');
  // A document changed: reviewed again (only what changed, see scopeTask).
  const again = JSON.parse(readFileSync(statePath, "utf8")); again.stage = "docs_update"; writeFileSync(statePath, JSON.stringify(again));
  writeFileSync(docs.changelog, "- done\n- and more\n");
  const changed = handIn();
  expect(changed).not.toContain("docs_review_skipped");
  expect(changed).toContain('"event":"accepted","stage":"docs_update","outcome":"done","next":"docs_review"');
});

test("a code review records the code it is given when it is dispatched, through the real dispatch", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-review-start-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  const git = (...args: string[]) => { const r = Bun.spawnSync(["git", "-C", repo, ...args]); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
  git("init", "-q"); git("config", "user.name", "T"); git("config", "user.email", "t@example.test");
  writeFileSync(join(repo, "app.ts"), "export const a = 1;\n"); git("add", "."); git("commit", "-qm", "base");
  writeFileSync(join(repo, "app.ts"), "export const a = 2;\n");
  const skill = join(dir, ".shared-agent-skills", "claude", "cross-model-review"); mkdirSync(skill, { recursive: true }); writeFileSync(join(skill, "SKILL.md"), "# review\n");
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "request", stage: "code_review", repo_path: repo, artifacts: {}, history: [] }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1, worker_agent: "claude" }));
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
  'terminal show') echo '{"ok":true,"result":{"terminal":{"handle":"term_worker","connected":true,"writable":true,"agentIdentity":"claude","worktreePath":"${repo}","ptyId":"pty","incarnationId":"launch1"}}}' ;;
  'terminal rename') echo '{"ok":true,"result":{}}' ;;
  'terminal wait') echo '{"ok":true,"result":{"wait":{"satisfied":true,"status":"running"}}}' ;;
  'terminal create') echo '{"ok":true,"result":{"terminal":{"handle":"term_worker","ptyId":"pty","incarnationId":"launch1"}}}' ;;
  'terminal read') echo '{"ok":true,"result":{"terminal":{"tail":["  ⏵⏵ bypass permissions on (shift+tab to cycle)"]}}}' ;;
  'orchestration task-create') echo '{"ok":true,"result":{"task":{"id":"task_original"}}}' ;;
  'orchestration dispatch') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_original","assignee_handle":"term_worker"},"preamble":"task prompt"}}' ;;
  'terminal send') echo '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted"],"requestId":"request_original"}}}}' ;;
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_original","run_id":"run_test","created_by_terminal_handle":"term_coordinator","status":"dispatched","dispatch_id":"ctx_original","assignee_handle":"term_worker"}]}}' ;;
  'orchestration dispatch-show') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_original","run_id":"run_test","task_id":"task_original","creator_handle":"term_coordinator","assignee_handle":"term_worker"}}}' ;;
  *) exit 99 ;;
esac
`);
  chmodSync(fake, 0o755);
  Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { env: { ...process.env, HOME: dir, ORCA_ADE_BIN: fake, ORCA_DISPATCH_RECEIPT_DIR: join(dir, "receipts"), ORCA_WORKFLOW_TURN_WAIT_SECONDS: "0" } });
  const tree = Bun.spawnSync(["bash", "-c", `cd '${repo}' && git add -A && git write-tree && git reset -q`]).stdout.toString().trim();
  const pending = JSON.parse(readFileSync(join(dir, "runner-pending.json"), "utf8"));
  expect(pending.stage).toBe("code_review");
  expect(pending.task).toBe("task_original");
  expect(pending.started_tree).toBe(tree);
});

test("a handoff killed while it waits (an agent's command timeout) still closes the new terminal that has not taken over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-handoff-kill-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "r"]).exitCode).toBe(0);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_old", worktree: dir, poll_seconds: 1 }));
  writeFileSync(join(dir, "coordinator-handoff.md"), "# 交接\n");
  const calls = join(dir, "calls"), fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\ncase "$1 $2" in\n  'terminal create') echo '{"ok":true,"result":{"terminal":{"handle":"term_slow"}}}' ;;\n  'terminal rename') echo '{"ok":true,"result":{}}' ;;
  'terminal send') echo '{"ok":true,"result":{"send":{"accepted":true}}}' ;;\n  'terminal wait') echo '{"ok":true,"result":{"wait":{"satisfied":true,"status":"running"}}}' ;;\n  'terminal close') echo '{"ok":true,"result":{"close":{"ptyKilled":true}}}' ;;\n  'orchestration run-show') echo '{"ok":true,"result":{"run":{"coordinator_handle":"term_old"}}}' ;;\n  *) echo '{"ok":true,"result":{}}' ;;\nesac\n`);
  chmodSync(fake, 0o755);
  const child = Bun.spawn([process.execPath, runner, "handoff", "--run-dir", dir, "--to", "codex"], { stdout: "pipe", stderr: "pipe",
    env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_DISPATCH_STARTUP_SECONDS: "0", ORCA_WORKFLOW_HANDOFF_WAIT_SECONDS: "60" } });
  for (let i = 0; i < 600 && !(existsSync(calls) && readFileSync(calls, "utf8").includes("run-show")); i++) await Bun.sleep(100);
  child.kill("SIGTERM");
  await child.exited;
  expect(readFileSync(calls, "utf8")).toContain("terminal close --terminal term_slow --json");
  expect(await new Response(child.stderr).text()).toContain("The runner is stopped and you are still this Run's coordinator");
});

for (const failure of ["rejected", "unready"] as const) test(`coordinator handoff stops before takeover when session naming is ${failure}`, () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-handoff-naming-"));
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const initialized = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflowctl.ts"), "init", "--run-dir", dir, "--request", "命名测试"]);
  expect(initialized.exitCode).toBe(0);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_old", worktree: dir, poll_seconds: 1 }));
  writeFileSync(join(dir, "coordinator-handoff.md"), "继续原任务");
  const calls = join(dir, "calls"), named = join(dir, "named"), fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
case "$1 $2" in
  'terminal create') echo '{"ok":true,"result":{"terminal":{"handle":"term_new"}}}' ;;
  'terminal send') touch '${named}'; echo '{"ok":true,"result":{"send":{"accepted":${failure !== "rejected"}}}}' ;;
  'terminal wait')
    if [ -e '${named}' ]; then echo '{"ok":true,"result":{"wait":{"satisfied":false,"status":"running"}}}';
    else echo '{"ok":true,"result":{"wait":{"satisfied":true,"status":"running"}}}'; fi ;;
  'orchestration run-show') echo '{"ok":true,"result":{"run":{"coordinator_handle":"term_old"}}}' ;;
  'terminal close') echo '{"ok":true,"result":{"close":{"ptyKilled":true}}}' ;;
  *) echo '{"ok":true,"result":{}}' ;;
esac
`);
  chmodSync(fake, 0o755);
  const result = Bun.spawnSync([process.execPath, runner, "handoff", "--run-dir", dir, "--to", "codex"],
    { env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_DISPATCH_STARTUP_SECONDS: "0" } });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("session naming failed");
  const log = readFileSync(calls, "utf8");
  expect(log).toContain("/rename Coordinator: 命名测试");
  expect(log).not.toContain("--text 你接手");
  expect(log).toContain("terminal close --terminal term_new");
  expect(JSON.parse(readFileSync(join(dir, "runner.json"), "utf8")).coordinator).toBe("term_old");
});

test("handoff opens a new coordinator on the other agent, tells it how to take the Run over, and changes no worker agent", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-handoff-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "邮件能力优化"]).exitCode).toBe(0);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_old", worktree: dir, poll_seconds: 1, container_sandbox_fallback: true }));
  const calls = join(dir, "calls"), fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\ncase "$1 $2" in\n  'terminal create') echo '{"ok":true,"result":{"terminal":{"handle":"term_new"}}}' ;;\n  'terminal rename') echo '{"ok":true,"result":{}}' ;;
  'terminal send') echo '{"ok":true,"result":{"send":{"accepted":true}}}' ;;\n  'terminal wait') echo '{"ok":true,"result":{"wait":{"satisfied":true,"status":"running"}}}' ;;\n  'terminal close') echo '{"ok":true,"result":{"close":{"ptyKilled":true}}}' ;;\n  'orchestration run-show') echo '{"ok":true,"result":{"run":{"coordinator_handle":"term_new"}}}' ;;\n  *) echo '{"ok":true,"result":{}}' ;;\nesac\n`);
  chmodSync(fake, 0o755);
  const handoff = (to: string) => Bun.spawnSync([process.execPath, runner, "handoff", "--run-dir", dir, "--to", to], { env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_DISPATCH_STARTUP_SECONDS: "0" } });
  // The note comes first: it is the old coordinator's own account.
  expect(handoff("codex").stderr.toString()).toContain("write the handoff note first");
  writeFileSync(join(dir, "coordinator-handoff.md"), "# 交接\n- 启动运行器前先问用户\n");
  const done = handoff("codex");
  expect(done.stdout.toString(), done.stderr.toString()).toContain('"event":"coordinator_handed_off"');
  const log = readFileSync(calls, "utf8");
  expect(log).toContain("terminal create --worktree path:" + dir + " --title Coordinator: 邮件能力优化 --command exec codex -c check_for_update_on_startup=false --ask-for-approval never --sandbox danger-full-access");
  expect(log).toContain("terminal send --terminal term_new --text /rename Coordinator: 邮件能力优化 --enter");
  const naming = log.indexOf("--text /rename Coordinator:");
  const takeover = log.indexOf("--text 你接手");
  expect(naming).toBeGreaterThan(log.indexOf("terminal wait"));
  expect(log.indexOf("terminal wait", naming)).toBeLessThan(takeover);
  expect(takeover).toBeGreaterThan(naming);
  expect(log).toContain("terminal wait --terminal term_new --for tui-idle");
  expect(log).toContain("orca orchestration run-use --id run_test --from term_new");
  expect(log).toContain("resume --run-dir " + dir + " --coordinator term_new");
  expect(log).toContain("不要加 --worker-agent");
  expect(JSON.parse(readFileSync(join(dir, "runner.json"), "utf8")).worker_agent).toBeUndefined();
  // Once the new coordinator holds the Run, the runner's record follows: mail replies and worker questions go to it.
  expect(JSON.parse(readFileSync(join(dir, "runner.json"), "utf8")).coordinator).toBe("term_new");
  // The new coordinator does not take over in time: its terminal is closed and the old one is told the runner is stopped.
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\ncase "$1 $2" in\n  'terminal create') echo '{"ok":true,"result":{"terminal":{"handle":"term_late"}}}' ;;\n  'terminal rename') echo '{"ok":true,"result":{}}' ;;
  'terminal send') echo '{"ok":true,"result":{"send":{"accepted":true}}}' ;;\n  'terminal wait') echo '{"ok":true,"result":{"wait":{"satisfied":true,"status":"running"}}}' ;;\n  'terminal close') echo '{"ok":true,"result":{"close":{"ptyKilled":true}}}' ;;\n  'orchestration run-show') echo '{"ok":true,"result":{"run":{"coordinator_handle":"term_new"}}}' ;;\n  *) echo '{"ok":true,"result":{}}' ;;\nesac\n`);
  const late = Bun.spawnSync([process.execPath, runner, "handoff", "--run-dir", dir, "--to", "claude"], { env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_DISPATCH_STARTUP_SECONDS: "0", ORCA_WORKFLOW_HANDOFF_WAIT_SECONDS: "1" } });
  expect(late.stderr.toString()).toContain("The runner is stopped and you are still this Run's coordinator");
  expect(readFileSync(calls, "utf8")).toContain("terminal close --terminal term_late --json");
  expect(readFileSync(calls, "utf8")).toContain("--command exec claude --permission-mode bypassPermissions --name 'Coordinator: 邮件能力优化'");
  // A runner lock taken on another host is never signalled.
  mkdirSync(join(dir, "runner.lock"));
  writeFileSync(join(dir, "runner.lock", "owner.json"), JSON.stringify({ pid: 1, host: "another-host", token: "t", started_at: new Date().toISOString() }));
  expect(handoff("claude").stderr.toString()).toContain("the runner lock was taken on another-host, not here");
  expect(JSON.parse(readFileSync(join(dir, "coordinator-handoffs.json"), "utf8"))[0]).toMatchObject({ from: "term_old", to: "term_new", agent: "codex" });
});

test("a stage's worker may hand in the following stage's work too; it is accepted by that stage's own rules, or the stage is dispatched as usual", () => {
  const setup = (mode: string) => {
    const dir = mkdtempSync(join(tmpdir(), "workflow-runner-carried-")), repo = join(dir, "repo"); mkdirSync(join(repo, "docs", "iterations"), { recursive: true });
    const git = (...args: string[]) => { const r = Bun.spawnSync(["git", "-C", repo, ...args]); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
    git("init", "-q"); git("config", "user.name", "T"); git("config", "user.email", "t@example.test");
    writeFileSync(join(repo, "app.ts"), "export const a = 1;\n"); git("add", "."); git("commit", "-qm", "first");
    const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
    const init = Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "r", "--development-mode", mode, "--development-mode-source", "SIMULATED user selection"]);
    expect(init.exitCode, init.stderr.toString()).toBe(0);
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: repo, poll_seconds: 1, worker_agent: "claude" }));
    const fakeOrca = join(dir, "fake-orca");
    writeFileSync(fakeOrca, `#!/bin/sh
echo "$*" >> '${join(dir, "orca-calls.log")}'
if [ "$1 $2" = "orchestration task-list" ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_w","status":"completed","result":"{\\"outcome\\":\\"succeeded\\",\\"reportedBy\\":\\"term_w\\"}"}]}}'; exit 0; fi
if [ "$1 $2" = "terminal close" ]; then echo '{"ok":true,"result":{"closed":1}}'; exit 0; fi
exit 99
`);
    chmodSync(fakeOrca, 0o755);
    const statePath = join(dir, "workflow-state.json");
    const resume = () => { const r = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fakeOrca, HOME: dir } }); return r.stdout.toString() + r.stderr.toString(); };
    const tasks = () => existsSync(join(dir, "tasks")) ? readdirSync(join(dir, "tasks")).map(name => readFileSync(join(dir, "tasks", name), "utf8")) : [];
    const calls = () => existsSync(join(dir, "orca-calls.log")) ? readFileSync(join(dir, "orca-calls.log"), "utf8") : "";
    return { dir, repo, statePath, resume, tasks, calls, state: () => JSON.parse(readFileSync(statePath, "utf8")), put: (state: any) => writeFileSync(statePath, JSON.stringify(state)) };
  };
  const carriedPlan = (dir: string) => join(dir, "handoffs", "carried-plan.json");
  // With both reviews omitted, the Spec's worker is told it may hand in the Plan as well, and where.
  const standard = setup("standard");
  standard.put({ ...standard.state(), stage: "spec" });
  standard.resume();
  const specTask = standard.tasks().find(text => text.includes("Stage: spec"))!;
  expect(specTask).toContain("This session also does the step that follows, plan");
  expect(specTask).toContain(carriedPlan(standard.dir));
  expect(specTask).toContain("Stage: plan.");
  // With the Spec review in the way, it is not.
  const full = setup("full");
  full.put({ ...full.state(), stage: "spec" });
  full.resume();
  expect(full.tasks().find(text => text.includes("Stage: spec"))).not.toContain("This session also does the step that follows");
  // The repair's worker may hand in the real-environment check; the report keeps coming with the PR as before.
  const repair = setup("standard");
  fixtureOrigin(repair.repo);
  const entry = (path: string) => ({ path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") });
  const doc = join(repair.dir, "doc.md"); writeFileSync(doc, "doc\n");
  repair.put({ ...repair.state(), stage: "test_fix", artifacts: { spec: entry(doc), plan: entry(doc), approval: { ...entry(doc), binds: { spec: entry(doc).sha256, plan: entry(doc).sha256 } } } });
  const repairOutput = repair.resume();
  expect(repair.tasks().find(text => text.includes("Stage: test_fix")) ?? repairOutput).toContain("This session also does the step that follows, e2e_verify");

  // The Spec is accepted with a Plan beside it: what is needed to use that Plan later is remembered.
  const spec = join(standard.repo, "docs", "iterations", "spec.md"); writeFileSync(spec, "# Spec\n\nREQ-1\nAC-1\n");
  const plan = join(standard.repo, "docs", "iterations", "plan.md"); writeFileSync(plan, "# Plan\n\nTASK-01 REQ-1 AC-1\n");
  mkdirSync(join(standard.dir, "handoffs"), { recursive: true });
  writeFileSync(carriedPlan(standard.dir), JSON.stringify({ stage: "plan", outcome: "done", artifacts: { plan } }));
  const specHandoff = join(standard.dir, "spec-handoff.json"); writeFileSync(specHandoff, JSON.stringify({ stage: "spec", outcome: "done", artifacts: { spec } }));
  const pendingSpec = { stage: "spec", handoff: specHandoff, dispatch_receipt: join(standard.dir, "receipt.json"), task: "task_w", terminal: "term_w", phase: "dispatched", sent_at: new Date().toISOString() };
  writeFileSync(join(standard.dir, "runner-pending.json"), JSON.stringify(pendingSpec));
  const acceptedSpec = standard.resume();
  expect(acceptedSpec).toContain('"event":"accepted","stage":"spec"');
  // (The Issue step that follows has no GitHub here; the runner stops there.)
  const remembered = JSON.parse(readFileSync(join(standard.dir, "carried-next.json"), "utf8"));
  expect(remembered).toMatchObject({ stage: "plan", from: "spec", through: ["spec_review", "issue"], task: "task_w", terminal: "term_w" });

  // What the round reaches changed between the task being written and its hand-in being accepted (as a repair's
  // reach is read again when the repair is accepted): work carried along was done to the old one and is dropped.
  const moved = setup("standard");
  moved.put({ ...moved.state(), stage: "spec" });
  moved.resume();
  const movedSpec = join(moved.repo, "docs", "iterations", "spec.md"); writeFileSync(movedSpec, "# Spec\n\nREQ-1\nAC-1\n");
  mkdirSync(join(moved.dir, "handoffs"), { recursive: true });
  writeFileSync(carriedPlan(moved.dir), JSON.stringify({ stage: "plan", outcome: "done", artifacts: { plan: movedSpec } }));
  // (Written whole when the task was; narrowed since.)
  writeFileSync(join(moved.dir, "scope.json"), JSON.stringify({ reason: "fix", acs: ["AC-1"], modules: ["app"], files: ["app.ts"], docs: false, why: "narrowed", paths: ["app.ts"], previous: {}, key: "fix-2", at: new Date().toISOString() }));
  const movedHandoff = join(moved.dir, "spec-handoff.json"); writeFileSync(movedHandoff, JSON.stringify({ stage: "spec", outcome: "done", artifacts: { spec: movedSpec } }));
  writeFileSync(join(moved.dir, "runner-pending.json"), JSON.stringify({ ...pendingSpec, handoff: movedHandoff, dispatch_receipt: join(moved.dir, "receipt.json") }));
  const movedOutput = moved.resume();
  expect(movedOutput).toContain('"event":"accepted","stage":"spec"');
  expect(movedOutput).toContain('"event":"carried_hand_in_not_used","stage":"plan","from":"spec","reason":"what this round reaches changed after the task was written"');
  expect(existsSync(join(moved.dir, "carried-next.json"))).toBe(false);
  expect(existsSync(carriedPlan(moved.dir))).toBe(false);

  // The same reach read again (a new time and key on it, as every reading has) is the same reach: what was carried stays.
  const same = setup("standard");
  const reach = (key: string) => JSON.stringify({ reason: "fix", acs: ["AC-1"], modules: ["app"], files: ["app.ts"], docs: false, why: "narrowed", paths: ["app.ts"], previous: {}, key, at: new Date().toISOString() });
  writeFileSync(join(same.dir, "scope.json"), reach("fix-1"));
  same.put({ ...same.state(), stage: "spec" });
  same.resume();
  const sameSpec = join(same.repo, "docs", "iterations", "spec.md"); writeFileSync(sameSpec, "# Spec\n\nREQ-1\nAC-1\n");
  mkdirSync(join(same.dir, "handoffs"), { recursive: true });
  writeFileSync(carriedPlan(same.dir), JSON.stringify({ stage: "plan", outcome: "done", artifacts: { plan: sameSpec } }));
  writeFileSync(join(same.dir, "scope.json"), reach("fix-2"));
  const sameHandoff = join(same.dir, "spec-handoff.json"); writeFileSync(sameHandoff, JSON.stringify({ stage: "spec", outcome: "done", artifacts: { spec: sameSpec } }));
  writeFileSync(join(same.dir, "runner-pending.json"), JSON.stringify({ ...pendingSpec, handoff: sameHandoff, dispatch_receipt: join(same.dir, "receipt.json") }));
  expect(same.resume()).not.toContain("what this round reaches changed after the task was written");
  expect(JSON.parse(readFileSync(join(same.dir, "carried-next.json"), "utf8"))).toMatchObject({ stage: "plan", from: "spec" });

  // The Run reaches the Plan stage: the Plan that came with the Spec is accepted by the Plan stage's own rules, with no dispatch.
  const atPlan = (handIn: object | undefined, history: object[] = []) => {
    const run = setup("standard"), state = run.state();
    const specFile = join(run.repo, "docs", "iterations", "spec.md"); writeFileSync(specFile, "# Spec\n\nREQ-1\nAC-1\n");
    const planFile = join(run.repo, "docs", "iterations", "plan.md"); writeFileSync(planFile, "# Plan\n\nTASK-01 REQ-1 AC-1\n");
    const specEntry = { path: specFile, sha256: createHash("sha256").update(readFileSync(specFile)).digest("hex") };
    const issue = join(run.dir, "issue.json"); writeFileSync(issue, JSON.stringify({ run_id: state.run_id, spec_sha256: specEntry.sha256, url: null, issues_disabled: true }));
    run.put({ ...state, stage: "plan", history: [...(state.history ?? []), ...history],
      artifacts: { ...state.artifacts, spec: specEntry, issue: { path: issue, sha256: createHash("sha256").update(readFileSync(issue)).digest("hex") } } });
    mkdirSync(join(run.dir, "handoffs"), { recursive: true });
    if (handIn) writeFileSync(carriedPlan(run.dir), JSON.stringify(typeof handIn === "function" ? (handIn as any)(planFile) : handIn));
    writeFileSync(join(run.dir, "carried-next.json"), JSON.stringify({ stage: "plan", from: "spec", through: ["spec_review", "issue"], after_history: (state.history ?? []).length,
      task: "task_w", terminal: "term_w", dispatch_receipt: join(run.dir, "receipt.json"), sent_at: new Date().toISOString() }));
    return { run, output: run.resume() };
  };
  const used = atPlan(((planFile: string) => ({ stage: "plan", outcome: "done", artifacts: { plan: planFile } })) as any);
  expect(used.output).toContain('"event":"accepted","stage":"plan"');
  expect(used.output).toContain('"event":"accepted_with_previous","stage":"plan","with":"spec"');
  expect(used.run.state().stage).not.toBe("plan");
  expect(used.run.tasks().some(text => text.includes("Stage: plan."))).toBe(false);
  expect(existsSync(join(used.run.dir, "carried-next.json"))).toBe(false);
  // One the Plan stage would send back is dropped, and the stage is dispatched on its own.
  const refused = atPlan({ stage: "plan", outcome: "done", artifacts: { plan: "/nowhere/plan.md" } });
  expect(refused.output).toContain('"event":"carried_hand_in_not_used","stage":"plan","from":"spec"');
  expect(refused.run.state().stage).toBe("plan");
  expect(refused.run.tasks().some(text => text.includes("Stage: plan."))).toBe(true);
  expect(existsSync(carriedPlan(refused.run.dir))).toBe(false);
  // In the light mode the Spec and the Plan are the one-page forms and nothing is given to sub-agents, but the code is
  // still read and what the change affects still found; the standard mode keeps the full forms.
  const light = setup("light");
  light.put({ ...light.state(), stage: "spec" });
  light.resume();
  const lightSpec = light.tasks().find(text => text.includes("Stage: spec"))!;
  expect(lightSpec).toContain("templates/requirements-light.md");
  expect(lightSpec).toContain("templates/plan-light.md");
  expect(lightSpec).toContain("The investigation is not lighter: read the code you will change before writing");
  expect(lightSpec).toContain("Do this investigation yourself");
  expect(lightSpec).not.toContain("give them to sub-agents at the same time");
  expect(lightSpec).toContain("This session also does the step that follows, plan");
  expect(specTask).toContain("templates/requirements.md");
  expect(specTask).toContain("give them to sub-agents at the same time");
  expect(specTask).not.toContain("requirements-light.md");
  // In the fast mode (a bug, an urgent problem) the developer writes a short problem note and the fix's few lines, in
  // its own session, and is told to reproduce the problem first; the standard mode's Spec goes to the planning agent.
  const fast = setup("fast");
  fast.put({ ...fast.state(), stage: "spec" });
  fast.resume();
  const fastSpec = fast.tasks().find(text => text.includes("Stage: spec"))!;
  expect(fastSpec).toContain("templates/requirements-note.md");
  expect(fastSpec).toContain("templates/plan-note.md");
  expect(fastSpec).toContain("Reproduce the problem first");
  expect(fastSpec).toContain("Keep it to about fifteen lines in all");
  expect(fastSpec).toContain("You fix it yourself in this same session afterwards");
  expect(fastSpec).not.toContain("give them to sub-agents at the same time");
  expect(fastSpec).toContain("This session also does the step that follows, plan");
  expect(fast.calls()).toContain("--title RD · r");
  expect(fast.calls()).toContain("exec claude --model opus");
  expect(standard.calls()).toContain("--title PM · r");
  expect(standard.calls()).not.toContain("--title RD · r");
  // With the Spec and Plan in, work starts on the user's choice of the mode: no approval is waited for.
  const specNote = join(fast.repo, "docs", "iterations", "note.md"); writeFileSync(specNote, "# 问题单\n\nREQ-01\nAC-01\n");
  const planNote = join(fast.repo, "docs", "iterations", "fix.md"); writeFileSync(planNote, "# 修法\n\nTASK-01\n");
  const noteEntry = (path: string) => ({ path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") });
  fast.put({ ...fast.state(), stage: "implementation_approval", artifacts: { ...fast.state().artifacts, spec: noteEntry(specNote), plan: noteEntry(planNote) } });
  rmSync(join(fast.dir, "runner-pending.json"), { force: true });
  const started = fast.resume();
  expect(started).toContain('"event":"development_mode_approved","mode":"fast","next":"implement"');
  expect(started).not.toContain("approval_pending");
  expect(fast.state().artifacts.approval).toBeDefined();
  // The same stage in the standard mode waits for the user.
  const waits = setup("standard");
  waits.put({ ...waits.state(), stage: "implementation_approval", artifacts: { ...waits.state().artifacts, spec: noteEntry(specNote), plan: noteEntry(planNote) } });
  const waited = waits.resume();
  expect(waited).toContain('"event":"approval_pending"');
  expect(waits.state().stage).toBe("implementation_approval");
  // Work a stage gives away (reviews and look-ups the worker adds included) goes to the agent the workflow names for
  // it (here Codex, with Claude's lighter model when Codex cannot run), through the sub-agent command, never the
  // worker's own tool; the worker still briefs, reviews and answers for it.
  expect(specTask).toContain("As to who that work goes to, this takes the place of what is said above: every piece of sub-agent work in this stage, the reviews and look-ups you add included, goes to codex");
  expect(specTask).toContain("not to your own sub-agent tool");
  expect(specTask).toMatch(/workflow-subagent\.ts' start --run-dir '\S+' --stage spec --brief FILE --read-only/);
  expect(specTask).toContain("It turns to claude opus by itself when the first cannot run");
  // The own tools are not named beside a command that replaces them, and sonnet is no sanctioned way around Codex.
  expect(specTask).not.toContain("(Claude: the Agent tool; Codex: its multi-agent sub-agents)");
  expect(specTask).not.toContain("the Agent tool's model setting");
  expect(specTask).toContain("Brief each one fully, since it starts knowing nothing of this task");
  expect(specTask).toContain("name the sub-agents you used (provider, model, how many), or say you used none and why");
  const repairTask = repair.tasks().find(text => text.includes("Stage: test_fix"))!;
  expect(repairTask).toMatch(/workflow-subagent\.ts' start --run-dir '\S+' --stage test_fix --brief FILE --files PATH,PATH \(the files it may change; a review or look-up takes --read-only instead\)/);
  expect(repairTask).toContain("Review what comes back before you use it");
  // The command gives the pieces to exactly what the text names: the runner writes that line beside it.
  expect(JSON.parse(readFileSync(join(repair.dir, "subagent-routing.json"), "utf8")).test_fix).toEqual([expect.objectContaining({ provider: "codex" }), { provider: "claude", model: "sonnet" }]);
  // Where the worker investigates alone (the light and fast modes' Spec), nothing is given away, so nothing is said of it.
  expect(lightSpec).not.toContain("the pieces you give away in this stage");
  expect(fastSpec).not.toContain("the pieces you give away in this stage");
  // The Run went somewhere else in between (here: back through the Spec): what was carried is stale.
  const stale = atPlan(((planFile: string) => ({ stage: "plan", outcome: "done", artifacts: { plan: planFile } })) as any, [{ from: "clarify", outcome: "answered", at: new Date().toISOString() }]);
  expect(stale.output).not.toContain("accepted_with_previous");
  expect(stale.run.tasks().some(text => text.includes("Stage: plan."))).toBe(true);
});

test("a PR check that failed while the merge waits for the user's approval is fixed without waiting for that approval", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-checks-before-approval-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "request"]).exitCode).toBe(0);
  const prPath = join(dir, "pr.json"), statePath = join(dir, "workflow-state.json");
  const pr = { url: "https://github.com/example/repo/pull/10", head_commit: "ac33fb823ba4becace60e1d96aac0f77ba43f2b9" };
  writeFileSync(prPath, JSON.stringify(pr));
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "merge_approval"; state.artifacts.pr = { path: prPath, sha256: createHash("sha256").update(readFileSync(prPath)).digest("hex") };
  const waiting = JSON.stringify(state);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_test", worktree: dir, poll_seconds: 1 }));
  const seen = join(dir, "gh-view.json");
  writeFileSync(join(dir, "gh"), `#!/usr/bin/env bun
import { readFileSync } from "node:fs";
const a = process.argv.slice(2);
if (a[0] === "pr" && a[1] === "view") { console.log(readFileSync(${JSON.stringify(seen)}, "utf8")); process.exit(0); }
process.exit(1);
`);
  chmodSync(join(dir, "gh"), 0o755);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir };
  const look = (view: object) => { writeFileSync(statePath, waiting); writeFileSync(seen, JSON.stringify(view));
    const r = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env }); return { out: r.stdout.toString() + r.stderr.toString(), state: JSON.parse(readFileSync(statePath, "utf8")) }; };
  const open = { url: pr.url, headRefOid: pr.head_commit, state: "OPEN" };
  const passed = { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS" };
  // Still running, or all passed: the Run goes on waiting for the user.
  const running = look({ ...open, statusCheckRollup: [passed, { __typename: "CheckRun", name: "test", status: "IN_PROGRESS" }] });
  expect(running.out).toContain('"event":"approval_pending"');
  expect(running.out).not.toContain("ci_failed");
  expect(running.state.stage).toBe("merge_approval");
  expect(look({ ...open, statusCheckRollup: [passed] }).state.stage).toBe("merge_approval");
  // A repository without checks, a PR whose head is no longer the commit asked about, a GitHub that cannot be read: left alone.
  expect(look({ ...open, statusCheckRollup: [] }).state.stage).toBe("merge_approval");
  expect(look({ ...open, headRefOid: "0000000000000000000000000000000000000000", statusCheckRollup: [{ ...passed, name: "test", conclusion: "FAILURE" }] }).state.stage).toBe("merge_approval");
  writeFileSync(join(dir, "gh"), "#!/bin/sh\nexit 1\n");
  expect(look({}).state.stage).toBe("merge_approval");
  // One failed, on the very commit the user is asked about: into the fix, named for the worker, the approval mail withdrawn.
  writeFileSync(join(dir, "gh"), `#!/usr/bin/env bun\nimport { readFileSync } from "node:fs";\nconsole.log(readFileSync(${JSON.stringify(seen)}, "utf8"));\n`);
  const failed = look({ ...open, statusCheckRollup: [passed, { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.example/1" }] });
  expect(failed.out).toContain('"event":"ci_failed","before":"merge_approval","checks":["test: FAILURE (https://ci.example/1)"]');
  expect(failed.state).toMatchObject({ stage: "test_fix", route: "test_loop", recheck: { trigger: "ci_failed", stages: ["e2e_verify"] } });
  expect(failed.state.bugs.at(-1)).toMatchObject({ channel: "ci", text: expect.stringContaining("while the merge waited for approval: test: FAILURE") });
  // Back at the approval with the same commit still failing (the repair could not fix it): not sent round again; the user decides.
  const failedView = { ...open, statusCheckRollup: [passed, { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }] };
  const again = (history: object[]) => { writeFileSync(statePath, JSON.stringify({ ...JSON.parse(waiting), history })); writeFileSync(seen, JSON.stringify(failedView));
    const r = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env }); return { out: r.stdout.toString() + r.stderr.toString(), state: JSON.parse(readFileSync(statePath, "utf8")) }; };
  const sent = (commit: string) => ({ at: "t", from: "merge_approval", outcome: "ci_failed", to: "test_fix", details: { trigger: "ci_failed", reason: `the PR checks failed on ${commit} while the merge waited for approval: test: FAILURE` } });
  const sameCommit = again([sent(pr.head_commit)]);
  expect(sameCommit.out).toContain('"event":"ci_failed_left_to_user","reason":"the checks failed on a commit they already sent back for repair"');
  expect(sameCommit.state.stage).toBe("merge_approval");
  expect(sameCommit.out).toContain('"event":"approval_pending"');
  // Five times already, on other commits: the sixth failure is the user's too; four before still leave it to the repair.
  const commits = (n: number) => Array.from({ length: n }, (_, i) => sent(String(i + 1).repeat(40)));
  const five = again(commits(5));
  expect(five.out).toContain("already sent this Run back 5 times");
  expect(five.state.stage).toBe("merge_approval");
  expect(again(commits(4)).state.stage).toBe("test_fix");
  // Once before, on another commit: this new commit's failure is still repaired.
  expect(again([sent("1111111111111111111111111111111111111111")]).state.stage).toBe("test_fix");
  // The user has written since the Run came to this approval, here in answer to a question the coordinator mailed them
  // (not the approval mail itself): what they said comes first, and the checks do not move the Run from under it.
  mkdirSync(join(dir, "mail"), { recursive: true });
  const question = join(dir, "mail", "coordinator_question-aaaaaaaaaaaa.json");
  const entered = { at: new Date(Date.now() - 600_000).toISOString(), from: "report", outcome: "done", to: "merge_approval" };
  writeFileSync(question, JSON.stringify({ kind: "coordinator_question", status: "sent", reply: { message_id: "r1", body: "先别合", received_at: new Date().toISOString() } }));
  const spoken = again([entered]);
  expect(spoken.out).toContain('"event":"ci_failed_left_to_user","reason":"the user has written since the Run came to this approval');
  expect(spoken.state.stage).toBe("merge_approval");
  // A reply from before this approval (an earlier round's) does not hold the repair back.
  writeFileSync(question, JSON.stringify({ kind: "coordinator_question", status: "sent", reply: { message_id: "r0", body: "好的", received_at: new Date(Date.now() - 3600_000).toISOString() } }));
  expect(again([entered]).state.stage).toBe("test_fix");
});

test("checks that all passed while the merge waits are told to the coordinator once, or merged on the user's pre-authorization", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-checks-passed-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "request"]).exitCode).toBe(0);
  const prPath = join(dir, "pr.json"), statePath = join(dir, "workflow-state.json");
  const pr = { url: "https://github.com/example/repo/pull/11", head_commit: "bc33fb823ba4becace60e1d96aac0f77ba43f2b9" };
  writeFileSync(prPath, JSON.stringify(pr));
  const base = JSON.parse(readFileSync(statePath, "utf8"));
  base.stage = "merge_approval"; base.artifacts.pr = { path: prPath, sha256: createHash("sha256").update(readFileSync(prPath)).digest("hex") };
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_test", worktree: dir, poll_seconds: 1 }));
  writeFileSync(join(dir, "gh"), `#!/bin/sh
if [ "$1 $2" = "pr view" ]; then echo '${JSON.stringify({ url: pr.url, headRefOid: pr.head_commit, state: "OPEN", statusCheckRollup: [{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS" }] })}'; exit 0; fi
exit 1
`);
  chmodSync(join(dir, "gh"), 0o755);
  const sends = join(dir, "sends.log");
  writeFileSync(join(dir, "orca"), `#!/bin/sh
case "$1 $2" in
'terminal send') echo "$@" >> '${sends}'; echo '{"ok":true,"result":{"send":{"prompt":{"requestId":"r","stages":["input_accepted","turn_started"]}}}}' ;;
*) echo '{"ok":true,"result":{"tasks":[],"messages":[]}}' ;;
esac
`);
  chmodSync(join(dir, "orca"), 0o755);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir, ORCA_ADE_BIN: join(dir, "orca") };
  const look = (state: object) => { writeFileSync(statePath, JSON.stringify(state));
    const r = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env }); return { out: r.stdout.toString() + r.stderr.toString(), state: JSON.parse(readFileSync(statePath, "utf8")) }; };
  const noticeKey = `passed-${pr.head_commit}`;
  const notice = () => listNotifications(dir).find(item => item.key === noticeKey);
  const wakes = () => existsSync(sends) ? readFileSync(sends, "utf8").split("\n").filter(line => line.includes("[workflow notification]")).length : 0;
  // Not pre-authorized: the coordinator hears it once for this commit, and the Run waits for the user.
  const first = look(base);
  expect(first.out).toContain('"event":"ci_passed_awaiting_approval"');
  expect(first.state.stage).toBe("merge_approval");
  expect(notice()).toMatchObject({ status: "pending", kind: "ci_passed" });
  expect(notice()!.body).toContain("every check passed");
  expect(wakes()).toBe(1);
  look(base);
  expect(wakes()).toBe(1);
  // Legacy text is never replayed: retries carry only the run-wide pure wake.
  writeFileSync(join(dir, "orca"), `#!/bin/sh\ncase "$1 $2" in\n'terminal send') echo "$@" >> '${sends}'; echo '{"ok":true,"result":{"send":{"prompt":{"requestId":"r2","stages":["input_accepted"]}}}}' ;;\n*) echo '{"ok":true,"result":{"tasks":[],"messages":[]}}' ;;\nesac\n`);
  const noticePath = join(dir, "notifications", `${notice()!.id}.json`), noticeRecord = JSON.parse(readFileSync(noticePath, "utf8"));
  noticeRecord.attempts[0].at_ms = Date.now() - 6 * 60_000; noticeRecord.next_attempt_ms = 0;
  writeFileSync(noticePath, JSON.stringify(noticeRecord));
  writeFileSync(join(dir, "notifications", "wake-state.json"), JSON.stringify({ next_at_ms: 0 }));
  look(base);
  expect(wakes()).toBe(2);
  expect(readFileSync(sends, "utf8")).not.toContain("every check passed");
  // An unknown coordinator transport with mail configured queues a notice-scoped fallback.
  writeFileSync(join(dir, "orca"), `#!/bin/sh\ncase "$1 $2" in\n'terminal send') echo "$@" >> '${sends}'; exit 7 ;;\n*) echo '{"ok":true,"result":{"tasks":[],"messages":[]}}' ;;\nesac\n`);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "runner.json"), "utf8")), mail_to: "owner@example.test" }));
  writeFileSync(join(dir, "notifications", "wake-state.json"), JSON.stringify({ next_at_ms: 0 }));
  const unknownPath = join(dir, "notifications", `${notice()!.id}.json`), unknown = JSON.parse(readFileSync(unknownPath, "utf8"));
  unknown.attempts[0].at_ms = Date.now() - 6 * 60_000; unknown.next_attempt_ms = 0;
  writeFileSync(unknownPath, JSON.stringify(unknown));
  look(base);
  expect(wakes()).toBe(3);
  const fallback = readdirSync(join(dir, "mail")).filter(name => name.endsWith(".json"))
    .map(name => JSON.parse(readFileSync(join(dir, "mail", name), "utf8"))).find(item => item.coordinator_notice === "notification");
  expect(fallback).toMatchObject({ notice_identity: notice()!.id, coordinator_notice_id: notice()!.instance_id });
  // Pre-authorized: approved on the user's recorded words for this commit, and on to the merge.
  const pre = { actor: "用户", channel: "conversation", source_text: "CI 过了就直接合", source_time: "2026-10-18T10:00:00Z", recorded_at: "2026-10-18T10:00:01Z" };
  const merged = look({ ...base, merge_preauthorization: pre });
  expect(merged.out).toContain('"event":"merge_approved_as_preauthorized"');
  expect(merged.state.stage).not.toBe("merge_approval");
  expect(JSON.parse(readFileSync(merged.state.artifacts.merge_approval.path, "utf8"))).toMatchObject({ decision: "workflow_merge_approved", source_text: "CI 过了就直接合", preauthorized_at: pre.recorded_at, subject: { head_commit: pr.head_commit } });
  // The approved merge notice is persisted, while terminal transport carries only the pure wake.
  expect(listNotifications(dir).some(item => item.key === `merged-${pr.head_commit}` && item.body.includes("approved on the user's earlier words"))).toBe(true);
  expect(readFileSync(sends, "utf8")).not.toContain("the merge was approved on the user's earlier words");
  // No check at all is not "the checks passed": nothing is approved on the words.
  const ghWith = (rollup: object[]) => { writeFileSync(join(dir, "gh"), `#!/bin/sh\nif [ "$1 $2" = "pr view" ]; then echo '${"${JSON}"}'; exit 0; fi\nexit 1\n`.replace("${JSON}", JSON.stringify({ url: pr.url, headRefOid: pr.head_commit, state: "OPEN", statusCheckRollup: rollup }))); };
  ghWith([]);
  const none = look({ ...base, merge_preauthorization: pre });
  expect(none.out).not.toContain("merge_approved_as_preauthorized");
  expect(none.state.stage).toBe("merge_approval");
  // The user has replied to a mail since the approval was asked for: their words come first, and the coordinator hears why.
  ghWith([{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS" }]);
  mkdirSync(join(dir, "mail"), { recursive: true });
  writeFileSync(join(dir, "mail", "approval-merge.json"), JSON.stringify({ kind: "approval", status: "sent", reply: { message_id: "m1", body: "等一下", received_at: new Date().toISOString() } }));
  rmSync(join(dir, "ci-passed-notice.json"), { force: true });
  const spoke = look({ ...base, merge_preauthorization: pre });
  expect(spoke.out).not.toContain("merge_approved_as_preauthorized");
  expect(spoke.state.stage).toBe("merge_approval");
  expect(notice()?.status).toBe("obsolete"); // this head's prior CI notice was retired when merge authorization advanced
});


for (const mode of ["with DR", "without DR", "without CR"] as const) test(`four PM document updates never trigger QA or CR (${mode}); DR owns revisions`, () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-document-boundary-")), repo = join(dir, "repo"); mkdirSync(repo);
  const git = (...args: string[]) => { const r = Bun.spawnSync(["git", "-C", repo, ...args]); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
  git("init", "-q"); git("config", "user.name", "T"); git("config", "user.email", "t@example.test");
  writeFileSync(join(repo, "app.ts"), "export const value = 1;\n"); git("add", "app.ts"); git("commit", "-qm", "reviewed");
  const baseline = git("rev-parse", "HEAD^{tree}"), artifacts = docsFixture(repo);
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "document delivery"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  const makeArtifact = (name: string, body: string) => { const path = join(dir, name); writeFileSync(path, body); return { path, sha256: createHash("sha256").update(body).digest("hex") }; };
  state.stage = "docs_update"; state.development_profile = { omit_stages: mode === "without DR" ? ["docs_review"] : mode === "without CR" ? ["code_review"] : [] };
  state.artifacts.spec = makeArtifact("spec.md", "requirements"); state.artifacts.implementation = makeArtifact("implementation.md", "delivered");
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "verified-trees.json"), JSON.stringify({ unit_tree: baseline, review_tree: baseline }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
  mkdirSync(join(repo, "server")); writeFileSync(join(repo, "server", "README.md"), "server documentation");
  writeFileSync(join(repo, "docs", "assets", "diagram.py"), "print('diagram')");
  writeFileSync(join(repo, "docs", "assets", "diagram.svg"), "<svg/>\n");
  writeFileSync(artifacts.project_design, "<html>DR must decide whether this is acceptable</html>");
  const fake = listingOrca(dir, [{ id: "task_w", run_id: "run_test", status: "completed", result: JSON.stringify({ outcome: "succeeded", reportedBy: "term_w" }) }]);
  const handIn = (stage: string, outcome: string, output: object) => {
    const handoff = join(dir, "document-handoff.json"); writeFileSync(handoff, JSON.stringify({ stage, outcome, artifacts: output }));
    writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage, handoff, task: "task_w", terminal: "term_w", phase: "dispatched",
      dispatch_receipt: protectedReceipt(dir, "document-receipt.json", "term_w", "task_w", "claude", repo), sent_at: new Date().toISOString() }));
    const result = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake } });
    const text = result.stdout.toString() + result.stderr.toString();
    expect(text).not.toContain("unreviewed_code_disposition"); expect(text).not.toContain('"event":"check_again"');
    expect(text).not.toContain("structure check");
    return text;
  };
  const marker = join(dir, "unexpected-suite-execution");
  const configPath = join(dir, "runner.json");
  writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), unit_command: `touch '${marker}'` }));
  const priorUnit = workerVerificationFixture(dir, repo), priorDigest = createHash("sha256").update(readFileSync(priorUnit)).digest("hex");
  const initialState = JSON.parse(readFileSync(statePath, "utf8")); initialState.artifacts.unit_results = { path: priorUnit, sha256: priorDigest };
  writeFileSync(statePath, JSON.stringify(initialState));
  const review = makeArtifact("docs-review.md", "DR decision");
  for (let revision = 0; revision < 4; revision++) {
    // A new PM update is explicitly arranged by the fixture, never a runner-generated rework.
    const before = JSON.parse(readFileSync(statePath, "utf8")); before.stage = "docs_update"; writeFileSync(statePath, JSON.stringify(before));
    writeFileSync(join(repo, "docs", "assets", "diagram.py"), `print('diagram ${revision}')\n`);
    writeFileSync(join(repo, "docs", "assets", "diagram.svg"), `<svg><!-- revision ${revision} --></svg>\n`);
    writeFileSync(join(repo, "server", "README.md"), `server explanation ${revision}\n`);
    expect(handIn("docs_update", "done", artifacts)).toContain('"event":"accepted","stage":"docs_update"');
    if (mode !== "without DR") {
      expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("docs_review");
      if (revision === 0) {
        expect(handIn("docs_review", "revise", { docs_review: review.path })).toContain('"outcome":"revise"');
        expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("docs_update");
        expect(handIn("docs_update", "done", artifacts)).toContain('"event":"accepted","stage":"docs_update"');
      }
      expect(handIn("docs_review", "pass", { docs_review: review.path })).toContain('"outcome":"pass"');
    }
    const after = JSON.parse(readFileSync(statePath, "utf8"));
    expect(after.stage).toBe("create_pr");
    expect(after.artifacts.unit_results).toMatchObject({ path: priorUnit, sha256: priorDigest });
    expect(after.history.some((entry: any) => ["e2e_verify", "code_review"].includes(entry.to))).toBe(false);
    expect(after.history.some((entry: any) => String(entry.details?.trigger ?? "").startsWith("code_changed"))).toBe(false);
    expect(existsSync(marker)).toBe(false);
  }

});

// RD's agent is chosen once per Run (runner.json rd_agent) when workflow.yaml leaves RD on "auto"; every RD stage follows it.
function rdDispatch(stage: string, runner: Record<string, unknown>, o: { authors?: Record<string, unknown>; quota?: string; workflow?: (text: string) => string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), `workflow-runner-rd-${stage}-`)), repo = join(dir, "repo"); mkdirSync(repo);
  fixtureOrigin(repo);
  const codexHome = join(dir, "codex"); mkdirSync(codexHome);
  writeFileSync(join(codexHome, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6-sol", priority: 1 }, { slug: "gpt-6-astra", priority: 2 }] }));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runnerScript = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const flow = o.workflow ? join(dir, "custom-workflow.yaml") : undefined;
  if (flow) writeFileSync(flow, o.workflow!(readFileSync(resolve(import.meta.dir, "../workflow.yaml"), "utf8")));
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "request", ...(flow ? ["--workflow", flow] : [])]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = stage;
  for (const name of ["spec", "plan"]) {
    const path = join(dir, `${name}.md`); writeFileSync(path, name === "spec" ? "REQ-1 fixture\nAC-1 fixture\n" : "T1 fixture\n");
    state.artifacts[name] = { path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
  }
  writeFileSync(statePath, JSON.stringify(state));
  mkdirSync(join(dir, ".shared-agent-skills/codex/cross-model-review"), { recursive: true });
  writeFileSync(join(dir, ".shared-agent-skills/codex/cross-model-review/SKILL.md"), "review");
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1, ...runner }));
  const kept = o.authors?.RD as any;
  if (o.authors) writeFileSync(join(dir, "authors.json"), JSON.stringify(Object.fromEntries(Object.entries(o.authors).map(([role, a]: [string, any]) =>
    [role, { ...a, dispatch_receipt: protectedReceipt(dir, `${role}-receipt.json`, a.terminal, a.task, a.agent, repo) }]))));
  const quotaFile = join(dir, "quota.json");
  writeFileSync(quotaFile, JSON.stringify(o.quota ? { [o.quota]: { until: new Date(Date.now() + 3_600_000).toISOString(), reason: "limit", at: new Date().toISOString() } } : {}));
  const calls = join(dir, "calls.txt"), fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
case "$1 $2" in
  'terminal rename') echo '{"ok":true,"result":{}}' ;;
  'terminal wait') echo '{"ok":true,"result":{"wait":{"satisfied":true,"status":"running"}}}' ;;
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_new","run_id":"run_test","created_by_terminal_handle":"term_coordinator","status":"blocked"}]}}' ;;
  'terminal show') echo '{"ok":true,"result":{"terminal":{"handle":"term_rd","connected":true,"writable":true,"agentIdentity":"${kept?.agent ?? "claude"}","worktreePath":"${repo}","ptyId":"pty","incarnationId":"launch1"}}}' ;;
  'orchestration task-create') echo '{"ok":true,"result":{"task":{"id":"task_new"}}}' ;;
  'orchestration dispatch') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_new"},"preamble":"preamble"}}' ;;
  'terminal send') echo '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted","turn_started"],"requestId":"req"}}}}' ;;
  'orchestration dispatch-show') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_new","run_id":"run_test","task_id":"task_new","creator_handle":"term_coordinator","assignee_handle":"term_rd"}}}' ;;
  'terminal close') echo '{"ok":true,"result":{"closed":1}}' ;;
  *) exit 99 ;;
esac
`);
  chmodSync(fake, 0o755);
  const run = Bun.spawnSync([process.execPath, runnerScript, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake, CODEX_HOME: codexHome, HOME: dir, ORCA_WORKFLOW_QUOTA_FILE: quotaFile } });
  const tasks = existsSync(join(dir, "tasks")) ? readdirSync(join(dir, "tasks")).map(name => readFileSync(join(dir, "tasks", name), "utf8")) : [];
  return { out: run.stdout.toString() + run.stderr.toString(), log: existsSync(calls) ? readFileSync(calls, "utf8") : "", tasks };
}
const created = (log: string) => log.split("\n").find(line => line.startsWith("terminal create")) ?? "";

test("an auto RD runs on the agent chosen for the Run; only RD follows it, and old Runs, written-in providers and --worker-agent keep theirs", () => {
  const codex = { rd_agent: "codex", rd_agent_source: "Issue 标签：bug" };
  // Codex chosen: a new RD session is a Codex one on the shared Codex model.
  const implement = rdDispatch("implement", codex);
  expect(created(implement.log), implement.out).toContain("exec codex");
  expect(created(implement.log)).toContain("--model gpt-6-sol");
  // Other roles in the same Run keep their own agent: the PM stays on Claude.
  const spec = rdDispatch("spec", codex);
  expect(created(spec.log), spec.out).toMatch(/ claude --model opus /);
  // Later RD stages go back to the RD session kept from the implementation instead of opening a new one.
  for (const stage of ["code_review", "e2e_verify", "test_fix"]) {
    const later = rdDispatch(stage, codex, { authors: { RD: { terminal: "term_rd", task: "task_impl", agent: "codex", model: "gpt-6-sol" } } });
    expect(later.log, later.out).toContain("orchestration dispatch --task task_new --to term_rd");
    expect(later.log).not.toContain("terminal create");
  }
  // Codex out of quota: the RD stage goes to Claude on RD's model, and the fallback is logged.
  const fallback = rdDispatch("implement", codex, { quota: "codex" });
  expect(fallback.out).toContain('"event":"agent_fallback","stage":"implement","agent":"claude"');
  expect(created(fallback.log)).toMatch(/ claude --model opus /);
  // A Run started before the choice existed has none recorded: Claude Opus, as before.
  const old = rdDispatch("implement", {});
  expect(created(old.log), old.out).toMatch(/ claude --model opus /);
  // A workflow file that writes RD's provider in keeps it, and --worker-agent still puts the whole Run on one agent.
  const written = rdDispatch("implement", { rd_agent: "claude", rd_agent_source: "x" }, { workflow: text => text.replace(/\n  RD:\n(    #.*\n)*    provider: auto\n    model: opus\n/, "\n  RD:\n    provider: codex\n    model: sol\n") });
  expect(created(written.log), written.out).toContain("exec codex");
  const forced = rdDispatch("implement", { worker_agent: "codex", rd_agent: "claude", rd_agent_source: "x" });
  expect(created(forced.log), forced.out).toContain("exec codex");
});

test("the delivery report names RD's agent as configured and as its session actually ran", () => {
  const facts = (runner: Record<string, unknown>, o: Parameters<typeof rdDispatch>[2] = {}) => {
    const { tasks, out } = rdDispatch("create_pr", runner, o);
    const task = tasks.find(text => text.includes("report-facts.md"));
    expect(task, out).toBeDefined();
    return readFileSync(task!.match(/in (\S+report-facts\.md)/)![1], "utf8");
  };
  const rd = (agent: string) => ({ RD: { terminal: "term_rd", task: "task_impl", agent, model: agent === "codex" ? "gpt-6-sol" : "opus" } });
  expect(facts({ rd_agent: "codex", rd_agent_source: "Issue 标签：bug" }, { authors: rd("codex") }))
    .toContain("- RD 执行程序：按配置为 codex（auto 首选 codex，来源：Issue 标签：bug）；实际 RD 会话：codex\n");
  expect(facts({ rd_agent: "codex", rd_agent_source: "Issue 标签：bug" }, { authors: rd("claude") })).toContain("实际 RD 会话：claude（额度不足时回退）");
  expect(facts({})).toContain("按配置为 claude（auto 首选 claude，来源：未记录（按默认 Claude））；实际 RD 会话：未记录");
  expect(facts({ worker_agent: "codex", rd_agent: "claude", rd_agent_source: "x" })).toContain("按配置为 codex（本 Run 用 --worker-agent 指定所有阶段用 codex）");
  expect(facts({ rd_agent: "claude", rd_agent_source: "x" }, { workflow: text => text.replace(/\n  RD:\n(    #.*\n)*    provider: auto\n    model: opus\n/, "\n  RD:\n    provider: codex\n    model: sol\n") }))
    .toContain("按配置为 codex（工作流配置写死 codex）");
});

test("start records RD's agent and why, and refuses an unknown agent or one given without a reason", () => {
  const start = (extra: string[] = [], workflow?: string) => {
    const dir = mkdtempSync(join(tmpdir(), "workflow-runner-rd-start-"));
    const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts"), fake = join(dir, "orca");
    expect(Bun.spawnSync(["git", "init", "-q", dir]).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "baseline"]).exitCode).toBe(0);
    writeFileSync(fake, `#!/bin/sh\nif [ "$1" = terminal ]; then echo '{"ok":true,"result":{"terminal":{"worktreePath":"${dir}"}}}'; exit 0; fi\nif [ "$1" = orchestration ] && [ "$2" = run-show ]; then echo '{"ok":true,"result":{"run":{"id":"run_test","coordinator_handle":"term_expected"}}}'; exit 0; fi\nexit 99\n`);
    chmodSync(fake, 0o755);
    const customPath = join(dir, "custom-workflow.yaml");
    if (workflow !== undefined) writeFileSync(customPath, workflow);
    const r = Bun.spawnSync([process.execPath, runner, "start", "--run-dir", dir, "--worktree", dir, "--coordinator", "term_expected",
      "--orca-run", "run_test", "--request", "one-line request", "--poll-seconds", "1",
      ...(workflow !== undefined ? ["--workflow", customPath] : []), ...extra],
    { env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_WORKFLOW_MAIL_TO: "" }, timeout: 300_000 });
    const config = existsSync(join(dir, "runner.json")) ? JSON.parse(readFileSync(join(dir, "runner.json"), "utf8")) : undefined;
    const statePath = join(dir, "workflow-state.json");
    const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : undefined;
    return { out: r.stdout.toString(), err: r.stderr.toString(), config, state, customPath };
  };
  const chosen = start(["--rd-agent", "codex", "--rd-agent-source", "协调者判断：修界面"]);
  expect(chosen.config, chosen.err).toMatchObject({ rd_agent: "codex", rd_agent_source: "协调者判断：修界面" });
  expect(chosen.out).toContain('"rd_agent":"codex","rd_agent_source":"协调者判断：修界面"');
  expect(start().config).toMatchObject({ rd_agent: "claude", rd_agent_source: "未指定，按默认 Claude" });
  const unknown = start(["--rd-agent", "gpt", "--rd-agent-source", "x"]);
  expect(unknown.err).toContain("--rd-agent must be claude or codex");
  expect(unknown.config).toBeUndefined();
  // A flag given without its value is refused, not read as "not given".
  const bare = start(["--rd-agent"]);
  expect(bare.err).toContain("--rd-agent must be claude or codex");
  expect(bare.config).toBeUndefined();
  const bareSource = start(["--rd-agent-source"]);
  expect(bareSource.err).toContain("--rd-agent-source requires --rd-agent");
  expect(bareSource.config).toBeUndefined();
  const unexplained = start(["--rd-agent", "codex"]);
  expect(unexplained.err).toContain("--rd-agent requires --rd-agent-source");
  expect(unexplained.config).toBeUndefined();
  const defaults = readFileSync(resolve(import.meta.dir, "../workflow.yaml"), "utf8");
  const custom = defaults.replace("    model: opus\n", "    model: sonnet\n");
  expect(custom).not.toBe(defaults);
  const tailored = start(["--development-mode", "light", "--development-mode-source", "User approved the light mode"], custom);
  expect(tailored.state, tailored.err).toMatchObject({ workflow_source: tailored.customPath, development_mode: "light" });
  expect(readFileSync(tailored.state.workflow_path, "utf8")).toBe(custom);
  const invalid = start([], defaults.replace(/(^entry:) .+/m, "$1 unknown_stage"));
  expect(invalid.err).toContain("unknown entry stage");
  expect(invalid.state).toBeUndefined();
});

test("chat start discovers its own session without a terminal handle and checks the bound Run", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-chat-start-"));
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts"), fake = join(dir, "orca");
  const coordinator = "orca_session_id:chat-one";
  writeFileSync(fake, `#!/usr/bin/env bun
const args=process.argv.slice(2), action=args.slice(0,2).join(' ');
let result;
if(args[0]==='status') result={caller:{orcaSessionId:'${coordinator}',live:true}};
else if(action==='worktree ps') result={worktrees:[{path:${JSON.stringify(dir)},agents:[{paneKey:'structured-agent-session-chat-one:tab',structuredHostOwned:true}]}]};
else if(action==='orchestration run-current') result={run:{id:process.env.TEST_BOUND_COORDINATOR?'run_other':'run_chat',coordinator_handle:null}};
else {console.error('unexpected '+action);process.exit(99)}
console.log(JSON.stringify({ok:true,result}));`);
  chmodSync(fake, 0o755);
  const invoke = (extra = {}) => Bun.spawnSync([process.execPath, runner, "start", "--run-dir", dir, "--worktree", dir,
    "--orca-run", "run_chat", "--request", "chat compatibility", "--poll-seconds", "0"],
    { env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_WORKFLOW_MAIL_TO: "", HOME: dir, ...extra } });
  const wrong = invoke({ TEST_BOUND_COORDINATOR: "orca_session_id:another" });
  expect(wrong.exitCode).toBe(1);
  expect(wrong.stderr.toString()).toContain("coordinator session is not bound to Run run_chat");
  expect(existsSync(join(dir, "workflow-state.json"))).toBe(false);
  const own = invoke();
  expect(own.exitCode).toBe(1); // Deliberate stop before dispatching any worker.
  expect(own.stderr.toString()).toContain("--poll-seconds must be 1..60");
  expect(existsSync(join(dir, "workflow-state.json"))).toBe(true);
});
