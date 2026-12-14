import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { worktreeTree } from "../scripts/workflow-git";
import { acceptedReviewBase, readAcceptedReview } from "../scripts/workflow-review-evidence";

const scripts = resolve(import.meta.dir, "../scripts");
test("a carried review baseline needs a verifiable Git main-sync relationship", () => {
  const f = fixture(false);
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", f.repo, ...args]).stdout.toString().trim();
  const forked = git("rev-parse", "HEAD");
  writeFileSync(join(f.repo, "main.txt"), "main update\n");
  git("add", "main.txt"); git("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "main update");
  const main = git("rev-parse", "HEAD"), carried = worktreeTree(f.repo, f.dir);
  const path = join(f.dir, "review-carry.json"), sync = join(f.dir, "main-sync.json");
  writeFileSync(path, JSON.stringify([{ from: f.started, to: carried, forked, main }]));
  expect(acceptedReviewBase(f.repo, f.started, carried, path, sync)).toBe(true);
  writeFileSync(path, JSON.stringify([{ from: f.started, to: carried, forked, main: forked }]));
  expect(acceptedReviewBase(f.repo, f.started, carried, path, sync)).toBe(false);
});

test("two main synchronizations keep the original accepted review as the baseline", () => {
  const f = fixture(false);
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", f.repo, ...args]).stdout.toString().trim();
  const firstCommit = git("rev-parse", "HEAD");
  writeFileSync(join(f.repo, "main.txt"), "one\n"); git("add", "main.txt");
  git("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "main one");
  const middleCommit = git("rev-parse", "HEAD"), middleTree = worktreeTree(f.repo, f.dir);
  writeFileSync(join(f.repo, "main.txt"), "two\n"); git("add", "main.txt");
  git("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "main two");
  const lastCommit = git("rev-parse", "HEAD"), lastTree = worktreeTree(f.repo, f.dir);
  const carry = join(f.dir, "review-carry.json"), sync = join(f.dir, "main-sync.json");
  writeFileSync(carry, JSON.stringify([{ from: f.started, to: middleTree, forked: firstCommit, main: middleCommit },
    { from: middleTree, to: lastTree, forked: middleCommit, main: lastCommit }]));
  expect(acceptedReviewBase(f.repo, f.started, lastTree, carry, sync)).toBe(true);
});

test("an incremental report keeps its accepted prior chain when its comparison base was carried", () => {
  const f = fixture(false), raw = join(f.dir, "review-raw.txt"), prior = join(f.dir, "prior.json"), current = join(f.dir, "current.json");
  writeFileSync(raw, "review evidence\n");
  const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  writeFileSync(prior, JSON.stringify({ review_tree: f.started, blocking_count: 0, reviews: [{ path: raw, sha256: digest(raw) }] }));
  writeFileSync(current, JSON.stringify({ review_tree: "carried-and-reviewed-tree", blocking_count: 0,
    review_scope: { mode: "incremental", base_tree: "main-carried-base", files: ["app.js"],
      prior: { path: prior, sha256: digest(prior), tree: f.started } },
    reviews: [{ path: raw, sha256: digest(raw) }] }));
  expect(readAcceptedReview(current, digest(current)).review_scope.base_tree).toBe("main-carried-base");
});
function fixture(changed = true) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-cr-self-fix-")), repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", "-C", repo, ...args]);
    expect(p.exitCode, p.stderr.toString()).toBe(0);
    return p.stdout.toString().trim();
  };
  git("init", "-q");
  writeFileSync(join(repo, "app.js"), "module.exports = { safe: false };\n");
  git("add", "app.js");
  git("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "base");
  const ctl = (...args: string[]) => Bun.spawnSync([process.execPath, join(scripts, "workflowctl.ts"), ...args, "--run-dir", dir]);
  expect(ctl("init", "--repo", repo, "--request", "CR repairs and reviews in the same Task").exitCode).toBe(0);
  const stateFile = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(stateFile, "utf8"));
  state.stage = "code_review";
  writeFileSync(stateFile, JSON.stringify(state));
  const started = worktreeTree(repo, dir);
  if (changed) writeFileSync(join(repo, "app.js"), "module.exports = { safe: true };\n");
  const reviewed = worktreeTree(repo, dir);
  const unit = join(dir, "unit.test.cjs");
  writeFileSync(unit, `const {test}=require('node:test');const assert=require('node:assert/strict');test('fixed code is safe',()=>assert.equal(require(${JSON.stringify(join(repo, "app.js"))}).safe,true));\n`);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, unit_command: `touch ${join(dir, "runner-must-not-run-tests")}`, poll_seconds: 1 }));
  // The previous version is a fixture. Only the simulated worker executes its own test command.
  writeFileSync(join(dir, "verified-trees.json"), JSON.stringify({ unit_tree: started }));
  const raw = join(dir, "codex-raw.txt");
  writeFileSync(raw, "independent final review: no critical or high findings\n");
  const handoff = join(dir, "handoff.json"), calls = join(dir, "calls.jsonl"), fake = join(dir, "orca");
  writeFileSync(join(dir, "receipt.json"), JSON.stringify({ run: "run_test", from: "term_coordinator", worktree: `path:${repo}`, task: "task_review", dispatch: "ctx_review", terminal: "term_rd", state: "turn_started", turn_started: true }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "code_review", task: "task_review", terminal: "term_rd", phase: "dispatched", started_tree: started, handoff, dispatch_receipt: join(dir, "receipt.json"), sent_at: new Date().toISOString() }));
  writeFileSync(fake, `#!/usr/bin/env python3
import sys,json
a=sys.argv[1:]
with open(${JSON.stringify(calls)},'a') as f:f.write(json.dumps(a)+'\\n')
if a[:2]==['orchestration','task-list']:r={'tasks':[{'id':'task_review','status':'completed','result':'{"outcome":"succeeded","reportedBy":"term_rd"}'}]}
elif a[:2]==['terminal','close']:r={'closed':1}
else:sys.exit(99)
print(json.dumps({'ok':True,'result':r}))
`);
  chmodSync(fake, 0o755);
  const reviews = () => [{ source: "codex", status: "completed", evidence: raw, review_tree: reviewed }, { source: "claude", status: "unavailable", reason: "fixture provider unavailable" }];
  const run = (report: object, carriedOnly: boolean | "current" = false, outcome = "pass", recheck?: string[], reviewFollowup?: object, preload?: string) => {
    const reportFile = join(dir, "review.json");
    let unitEvidence: string | undefined;
    if (changed) {
      const testedTree = worktreeTree(repo, dir);
      const result = Bun.spawnSync(["node", "--test", unit]);
      const log = join(dir, "worker-tests.log");
      writeFileSync(log, result.stdout);
      unitEvidence = join(dir, "unit-worker.json");
      writeFileSync(unitEvidence, JSON.stringify({ tree_sha256: testedTree, exit_code: result.exitCode, failed_tests: result.exitCode === 0 ? 0 : 1, tests_run: carriedOnly ? 0 : 1,
        checks: [{ status: carriedOnly ? "carried" : "fresh", command: `node --test ${unit}`, cwd: repo, tested_tree: carriedOnly === true ? started : testedTree,
          ...(carriedOnly ? { source: "prior worker", applicability: "claimed unchanged inputs" } : {}),
          exit_code: result.exitCode, failed_tests: result.exitCode === 0 ? 0 : 1, tests_run: 1,
          evidence: log, evidence_sha256: createHash("sha256").update(result.stdout).digest("hex") }] }));
    }
    writeFileSync(reportFile, JSON.stringify(report));
    writeFileSync(handoff, JSON.stringify({ stage: "code_review", outcome, artifacts: { code_review: reportFile, ...(unitEvidence ? { unit_results: unitEvidence } : {}) }, summary: "same Task repair and final review", ...(reviewFollowup ? { review_followup: reviewFollowup } : {}), ...(recheck ? { real_env_recheck: recheck } : {}) }));
    return Bun.spawnSync([process.execPath, ...(preload ? ["--preload", preload] : []), join(scripts, "workflow-runner.ts"), "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_WORKFLOW_QUOTA_FILE: join(dir, "quota.json") } });
  };
  return { dir, repo, ctl, started, reviewed, reviews, run, stateFile, calls };
}

test("CR repair records the final reviewed tree and accepts the worker tests in the same Task without runner execution", () => {
  const f = fixture();
  const p = f.run({ review_tree: f.reviewed, blocking_count: 0, findings: [], reviews: f.reviews() });
  expect(p.stdout.toString(), p.stderr.toString()).toContain('"event":"accepted","stage":"code_review","outcome":"pass"');
  const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
  const report = JSON.parse(readFileSync(state.artifacts.code_review.path, "utf8"));
  expect(report.review_tree).toBe(f.reviewed);
  expect(report.review_tree).not.toBe(f.started);
  const verified = JSON.parse(readFileSync(join(f.dir, "verified-trees.json"), "utf8"));
  expect(verified).toMatchObject({ review_tree: f.reviewed, unit_tree: f.reviewed });
  expect(existsSync(join(f.dir, "runner-must-not-run-tests"))).toBe(false);
  expect(JSON.parse(readFileSync(state.artifacts.unit_results.path, "utf8"))).toMatchObject({ exit_code: 0, failed_tests: 0, tests_run: 1, tree_sha256: f.reviewed });
  expect(report.reviews.map((r: any) => r.review_id)).toEqual(["task_review:codex"]);
  expect(report.unavailable).toEqual([{ source: "claude", reason: "fixture provider unavailable" }]);
});

test("a fix CR says changes what the real-environment check verifies is put to the coordinator; other fixes go on without stopping", () => {
  const f = fixture();
  const p = f.run({ review_tree: f.reviewed, blocking_count: 0, findings: [], reviews: f.reviews() }, false, "pass", ["按住说话查未连邮箱时出连接卡"]);
  expect(p.stdout.toString() + p.stderr.toString()).toContain('"event":"cr_fixed_real_behavior"');
  const hold = JSON.parse(readFileSync(join(f.dir, "coordinator-hold.json"), "utf8"));
  expect(hold.reason).toContain("按住说话查未连邮箱时出连接卡");
  expect(hold.reason).toContain(`git diff ${f.started} ${f.reviewed}`);
  expect(hold.reason).toContain("back decision to e2e_verify");
  // An ordinary fix names nothing: the Run goes on, nothing is put to the coordinator.
  const plain = fixture();
  const went = plain.run({ review_tree: plain.reviewed, blocking_count: 0, findings: [], reviews: plain.reviews() });
  expect(went.stdout.toString()).not.toContain("cr_fixed_real_behavior");
  expect(existsSync(join(plain.dir, "coordinator-hold.json"))).toBe(false);
  // Without the real-environment check in the mode, there is nothing to check again.
  const noQa = fixture();
  writeFileSync(noQa.stateFile, JSON.stringify({ ...JSON.parse(readFileSync(noQa.stateFile, "utf8")), development_profile: { omit_stages: ["e2e_verify"] } }));
  noQa.run({ review_tree: noQa.reviewed, blocking_count: 0, findings: [], reviews: noQa.reviews() }, false, "pass", ["something visible"]);
  expect(existsSync(join(noQa.dir, "coordinator-hold.json"))).toBe(false);
});

test("CR accepts the author applicability statement while preserving the original carried version", () => {
  const f = fixture();
  const p = f.run({ review_tree: f.reviewed, blocking_count: 0, findings: [], reviews: f.reviews() }, true);
  expect(p.stdout.toString() + p.stderr.toString()).toContain('"event":"accepted","stage":"code_review","outcome":"pass"');
  const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
  const report = JSON.parse(readFileSync(state.artifacts.unit_results.path, "utf8"));
  expect(report.tests_run).toBe(0);
  expect(report.checks[0]).toMatchObject({ status: "carried", tested_tree: f.started, source: "prior worker", applicability: "claimed unchanged inputs" });
});

const NOT_CARRIED = { changed: "changed code", sent_back: "code the coordinator sent back for its checks again", landed: "code after a change the user asked to land" } as const;
for (const kind of ["unchanged", "documents", ...Object.keys(NOT_CARRIED)] as Array<"unchanged" | "documents" | keyof typeof NOT_CARRIED>) test(`a code review of ${kind === "unchanged" ? "the very code the last review passed is carried, with no reviewer dispatched" : kind === "documents" ? "code unchanged since the last review, with only TODO.md edited, is carried" : `${NOT_CARRIED[kind]} is dispatched again`}`, () => {
  const changed = kind !== "unchanged" && kind !== "documents";
  const f = fixture();
  const first = f.run({ review_tree: f.reviewed, blocking_count: 0, findings: [], reviews: f.reviews() });
  expect(first.stdout.toString(), first.stderr.toString()).toContain('"event":"accepted","stage":"code_review"');
  const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
  expect(state.stage).not.toBe("code_review");
  // The Run comes back to the review (a later check sent it round again).
  const since = kind === "sent_back" ? [{ at: "t", from: "docs_update", outcome: "sent_back", to: "e2e_verify", details: { reason: "check it all again" } }, { at: "t", from: "e2e_verify", outcome: "pass", to: "code_review" }]
    : kind === "landed" ? [{ at: "t", from: "docs_update", outcome: "change_landed", to: "test_fix", details: { trigger: "change_landed" } }] : [];
  writeFileSync(f.stateFile, JSON.stringify({ ...state, stage: "code_review", history: [...state.history, ...since] }));
  if (kind === "changed") writeFileSync(join(f.repo, "app.js"), "module.exports = { safe: true, more: 1 };\n");
  if (kind === "documents") writeFileSync(join(f.repo, "TODO.md"), "- later\n");
  const again = Bun.spawnSync([process.execPath, join(scripts, "workflow-runner.ts"), "resume", "--run-dir", f.dir], { env: { ...process.env, ORCA_ADE_BIN: join(f.dir, "orca"), ORCA_WORKFLOW_QUOTA_FILE: join(f.dir, "quota.json") } });
  const output = again.stdout.toString() + again.stderr.toString();
  // Not carried: the runner goes on to dispatch the review (the fixture's Orca cannot open a terminal for it).
  if (changed) { expect(output).not.toContain("code_review_carried"); expect(output).toContain("the code_review dispatch"); return; }
  expect(output).toContain('"event":"code_review_carried"');
  if (kind === "unchanged") expect(JSON.parse(readFileSync(join(f.dir, "carried-code-reviews.json"), "utf8"))).toMatchObject([{ tree: f.reviewed }]);
  const after = JSON.parse(readFileSync(f.stateFile, "utf8"));
  expect(after.history.at(-1)).toMatchObject({ from: "code_review", outcome: "pass" });
  expect(after.stage).not.toBe("code_review");
  if (kind !== "documents") return;
  // Documents change once more and the Run comes back again: the same review is carried a second time.
  writeFileSync(join(f.repo, "TODO.md"), "- later\n- and later\n");
  writeFileSync(f.stateFile, JSON.stringify({ ...after, stage: "code_review" }));
  const third = Bun.spawnSync([process.execPath, join(scripts, "workflow-runner.ts"), "resume", "--run-dir", f.dir], { env: { ...process.env, ORCA_ADE_BIN: join(f.dir, "orca"), ORCA_WORKFLOW_QUOTA_FILE: join(f.dir, "quota.json") } });
  expect(third.stdout.toString() + third.stderr.toString()).toContain('"event":"code_review_carried"');
  expect(JSON.parse(readFileSync(f.stateFile, "utf8")).accepted_code_review.tree).toBe(f.reviewed);
});

test("a Run that reached the code review before the real-environment check gets that check once the review passes", () => {
  const f = fixture();
  const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
  writeFileSync(f.stateFile, JSON.stringify({ ...state, history: [...state.history, { at: "t", from: "implement", outcome: "done", to: "code_review" }] }));
  const p = f.run({ review_tree: f.reviewed, blocking_count: 0, findings: [], reviews: f.reviews() });
  expect(p.stdout.toString(), p.stderr.toString()).toContain('"event":"accepted","stage":"code_review","outcome":"pass","next":"e2e_verify"');
  const sent = JSON.parse(readFileSync(f.stateFile, "utf8"));
  expect(sent.stage).toBe("e2e_verify");
  // Once that check has run, the review (carried: the code is unchanged) goes on to the documents, not round again.
  writeFileSync(f.stateFile, JSON.stringify({ ...sent, stage: "code_review", history: [...sent.history, { at: "t", from: "e2e_verify", outcome: "pass", to: "code_review" }] }));
  const again = Bun.spawnSync([process.execPath, join(scripts, "workflow-runner.ts"), "resume", "--run-dir", f.dir], { env: { ...process.env, ORCA_ADE_BIN: join(f.dir, "orca"), ORCA_WORKFLOW_QUOTA_FILE: join(f.dir, "quota.json") } });
  expect(again.stdout.toString(), again.stderr.toString()).toContain('"event":"code_review_carried"');
  expect(JSON.parse(readFileSync(f.stateFile, "utf8")).stage).toBe("docs_update");
});

test("a mode without the real-environment check is not sent to it after the review", () => {
  const f = fixture();
  const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
  writeFileSync(f.stateFile, JSON.stringify({ ...state, development_profile: { omit_stages: ["e2e_verify"] }, history: [...state.history, { at: "t", from: "implement", outcome: "done", to: "code_review" }] }));
  const p = f.run({ review_tree: f.reviewed, blocking_count: 0, findings: [], reviews: f.reviews() });
  expect(p.stdout.toString(), p.stderr.toString()).toContain('"event":"accepted","stage":"code_review","outcome":"pass","next":"docs_update"');
});

test("carried tests of the current code stand when no tests were accepted here before", () => {
  const f = fixture();
  writeFileSync(join(f.dir, "verified-trees.json"), "{}");
  const p = f.run({ review_tree: f.reviewed, blocking_count: 0, findings: [], reviews: f.reviews() }, "current");
  expect(p.stdout.toString() + p.stderr.toString()).not.toContain("run and report fresh affected checks");
  expect(JSON.parse(readFileSync(join(f.dir, "verified-trees.json"), "utf8")).unit_tree).toBe(f.reviewed);
});

test("a review whose code is unchanged while only TODO.md changed during it is accepted, not sent back or crashed", () => {
  const f = fixture();
  writeFileSync(join(f.repo, "TODO.md"), "- written while the review read the code\n");
  const p = f.run({ review_tree: f.reviewed, blocking_count: 0, findings: [], reviews: f.reviews() });
  const output = p.stdout.toString() + p.stderr.toString();
  expect(output).toContain('"event":"accepted","stage":"code_review","outcome":"pass"');
  expect(output).not.toContain("reviewed another delivery version");
  expect(output).not.toContain("code changed after the final review");
  // Bound to the version the review read, so a later incremental review can build on it.
  expect(JSON.parse(readFileSync(f.stateFile, "utf8")).accepted_code_review.tree).toBe(f.reviewed);
});

test("carried tests run on the current code stand after the code changed since the last accepted tests", () => {
  // A check that already ran on this code, reported carried, covers the change without a rerun.
  const f = fixture();
  const p = f.run({ review_tree: f.reviewed, blocking_count: 0, findings: [], reviews: f.reviews() }, "current");
  expect(p.stdout.toString() + p.stderr.toString()).not.toContain("run and report fresh affected checks");
  expect(JSON.parse(readFileSync(join(f.dir, "verified-trees.json"), "utf8")).unit_tree).toBe(f.reviewed);
});

test("carried evidence can retain its original source from outside this Run", () => {
  const f = fixture();
  writeFileSync(join(f.dir, "verified-trees.json"), "{}");
  const p = f.run({ review_tree: f.reviewed, blocking_count: 0, findings: [], reviews: f.reviews() }, true);
  expect(p.stdout.toString() + p.stderr.toString()).toContain('"event":"accepted","stage":"code_review","outcome":"pass"');
  const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
  const report = JSON.parse(readFileSync(state.artifacts.unit_results.path, "utf8"));
  expect(report.tests_run).toBe(0);
  expect(report.checks[0]).toMatchObject({ status: "carried", tested_tree: f.started, source: "prior worker" });
});

test("CR self-fix sends a premature high-severity handoff back to its worker", () => {
  const f = fixture();
  const pendingPath = join(f.dir, "runner-pending.json"), pending = JSON.parse(readFileSync(pendingPath, "utf8"));
  writeFileSync(pendingPath, JSON.stringify({ ...pending, cr_self_fix: true }));
  const p = f.run({ review_tree: f.reviewed, blocking_count: 1, findings: [{ severity: "high", file: "app.js" }], reviews: f.reviews() }, false, "high_severity");
  expect(p.stdout.toString() + p.stderr.toString()).toContain('"event":"handoff_sent_back","stage":"code_review"');
  expect(p.stdout.toString() + p.stderr.toString()).not.toContain("unreadable_verdict");
});

for (const kind of ["missing final version", "code changed after final review", "provider reviewed another version"] as const) {
  test(`CR repair refuses ${kind}`, () => {
    const f = fixture(), reviews = f.reviews();
    if (kind === "code changed after final review") writeFileSync(join(f.repo, "app.js"), "module.exports = { safe: true, extra: true };\n");
    if (kind === "provider reviewed another version") reviews[0].review_tree = f.started;
    const report = { ...(kind === "missing final version" ? {} : { review_tree: f.reviewed }), blocking_count: 0, findings: [], reviews };
    const p = f.run(report);
    expect(p.stdout.toString(), p.stderr.toString()).toContain('"event":"handoff_sent_back","stage":"code_review"');
    expect(JSON.parse(readFileSync(f.stateFile, "utf8")).stage).toBe("code_review");
    expect(existsSync(join(f.dir, "verified-trees.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(f.dir, "verified-trees.json"), "utf8")).review_tree).toBeUndefined();
  });
}

test("an unchanged legacy CR remains valid without a final tree field", () => {
  const f = fixture(false);
  const reviews = f.reviews().map(({ review_tree, ...review }) => review);
  const p = f.run({ blocking_count: 0, findings: [], reviews });
  expect(p.stdout.toString(), p.stderr.toString()).toContain('"event":"accepted","stage":"code_review","outcome":"pass"');
  expect(JSON.parse(readFileSync(join(f.dir, "verified-trees.json"), "utf8")).review_tree).toBe(f.started);
  expect(existsSync(join(f.dir, "verification"))).toBe(false);
});

test("review evidence accepts the path alias and rejects conflicting raw files", () => {
  const legacy = fixture(false);
  const reviews = legacy.reviews().map(({ evidence, ...entry }) => ({ ...entry, ...(evidence ? { path: evidence } : {}) }));
  const clean = legacy.run({ review_tree: legacy.reviewed, blocking_count: 0, findings: [], reviews });
  expect(clean.stdout.toString(), clean.stderr.toString()).toContain('"event":"accepted","stage":"code_review","outcome":"pass"');
  const accepted = JSON.parse(readFileSync(legacy.stateFile, "utf8")).artifacts.code_review;
  expect(JSON.parse(readFileSync(accepted.path, "utf8")).reviews[0].path).toBe(reviews[0].path!);

  const conflict = fixture(false);
  const conflicting = conflict.reviews().map(entry => ({ ...entry, ...(entry.evidence ? { path: join(conflict.dir, "other.txt") } : {}) }));
  const rejected = conflict.run({ review_tree: conflict.reviewed, blocking_count: 0, findings: [], reviews: conflicting });
  expect(rejected.stdout.toString() + rejected.stderr.toString()).toContain("names two different raw output files");
  expect(JSON.parse(readFileSync(conflict.stateFile, "utf8")).stage).toBe("code_review");
});

test("a full CR report refuses an explicitly incremental provider receipt", () => {
  const f = fixture(false), reviews: any[] = f.reviews();
  reviews[0].review_scope = { mode: "incremental", base_tree: f.started, files: ["app.js"] };
  const p = f.run({ review_tree: f.reviewed, review_scope: { mode: "full" }, blocking_count: 0, findings: [], reviews });
  expect(p.stdout.toString(), p.stderr.toString()).toContain('"event":"handoff_sent_back","stage":"code_review"');
  expect(JSON.parse(readFileSync(f.stateFile, "utf8")).stage).toBe("code_review");
});

test("tree-sha reports dirty and untracked code without changing the real Git index", () => {
  const f = fixture(), index = join(f.repo, ".git/index"), before = readFileSync(index);
  writeFileSync(join(f.repo, "new.js"), "module.exports = 1;\n");
  const p = f.ctl("tree-sha");
  expect(p.exitCode, p.stderr.toString()).toBe(0);
  expect(p.stdout.toString().trim()).toBe(worktreeTree(f.repo, f.dir));
  expect(readFileSync(index)).toEqual(before);
});

test("an unchanged CR still refuses an explicitly contradictory provider version", () => {
  const f = fixture(false), reviews = f.reviews();
  reviews[0].review_tree = "another-code-version";
  const p = f.run({ review_tree: f.reviewed, blocking_count: 0, findings: [], reviews });
  expect(p.stdout.toString(), p.stderr.toString()).toContain('"event":"handoff_sent_back","stage":"code_review"');
  expect(JSON.parse(readFileSync(f.stateFile, "utf8")).stage).toBe("code_review");
});

function installAcceptedScope(f: ReturnType<typeof fixture>) {
  const priorPath = join(f.dir, "accepted-prior-review.json"), priorRaw = join(f.dir, "prior-codex.txt");
  writeFileSync(priorRaw, "fixture accepted independent prior review");
  // Establish the baseline through the public pass gate, then simulate the subsequent repair.
  writeFileSync(join(f.repo, "app.js"), "module.exports = { safe: false };\n");
  const prior = JSON.stringify({ review_tree: f.started, diff_sha256: f.ctl("diff-sha").stdout.toString().trim(),
    blocking_count: 0, unavailable: [{ source: "claude", reason: "fixture unavailable" }],
    reviews: [{ source: "codex", review_id: "fixture-prior", path: priorRaw,
      sha256: createHash("sha256").update(readFileSync(priorRaw)).digest("hex") }] });
  writeFileSync(priorPath, prior);
  const priorSha = createHash("sha256").update(prior).digest("hex");
  const recorded = f.ctl("record", "--artifact", "code_review", "--file", priorPath);
  expect(recorded.exitCode, recorded.stderr.toString()).toBe(0);
  const accepted = f.ctl("transition", "--outcome", "pass");
  expect(accepted.exitCode, accepted.stderr.toString()).toBe(0);
  const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
  expect(state.accepted_code_review).toMatchObject({ path: priorPath, sha256: priorSha, tree: f.started });
  state.stage = "code_review";
  writeFileSync(f.stateFile, JSON.stringify(state));
  writeFileSync(join(f.repo, "app.js"), "module.exports = { safe: true };\n");
  writeFileSync(join(f.dir, "scope.json"), JSON.stringify({ reason: "bug_fix", key: "fixture-impact", acs: ["AC-01"], modules: [], docs: false,
    why: "repair affects the changed module", paths: ["app.js"], files: ["app.js"], base: f.started, previous: { code_review: priorPath }, at: "2026-10-08T02:00:00Z" }));
  const reviewScope = { mode: "incremental", base_tree: f.started, files: ["app.js"] };
  return { reviewScope, priorPath, priorSha };
}

test("the controller refuses an incremental baseline that was never accepted", () => {
  const f = fixture(false), priorPath = join(f.dir, "orphan-review.json"), raw = join(f.dir, "codex-raw.txt");
  const rawSha = createHash("sha256").update(readFileSync(raw)).digest("hex");
  writeFileSync(priorPath, JSON.stringify({ review_tree: f.started, blocking_count: 0,
    reviews: [{ source: "codex", path: raw, sha256: rawSha }] }));
  const reportPath = join(f.dir, "incremental-orphan.json");
  writeFileSync(reportPath, JSON.stringify({ review_tree: f.reviewed, diff_sha256: f.ctl("diff-sha").stdout.toString().trim(),
    blocking_count: 0, reviews: [{ source: "codex", review_id: "fixture-current", path: raw, sha256: rawSha }],
    unavailable: [{ source: "claude", reason: "fixture unavailable" }],
    review_scope: { mode: "incremental", base_tree: f.started, files: ["app.js"],
      prior: { path: priorPath, sha256: createHash("sha256").update(readFileSync(priorPath)).digest("hex"), tree: f.started } } }));
  const before = readFileSync(f.stateFile, "utf8");
  const result = f.ctl("record", "--artifact", "code_review", "--file", reportPath);
  expect(result.exitCode).not.toBe(0);
  expect(readFileSync(f.stateFile, "utf8")).toBe(before);
});

test("post-pass review records the delta and its accepted prior coverage", () => {
  const f = fixture(), { reviewScope, priorPath, priorSha } = installAcceptedScope(f);
  const p = f.run({ review_tree: f.reviewed, review_scope: reviewScope, blocking_count: 0, findings: [],
    reviews: f.reviews().map(review => review.status === "completed" ? { ...review, review_scope: reviewScope } : review) });
  expect(p.stdout.toString(), p.stderr.toString()).toContain('"event":"accepted","stage":"code_review","outcome":"pass"');
  const after = JSON.parse(readFileSync(f.stateFile, "utf8"));
  const accepted = JSON.parse(readFileSync(after.artifacts.code_review.path, "utf8"));
  expect(accepted.review_scope).toMatchObject({ mode: "incremental", base_tree: f.started, files: ["app.js"], prior: { path: priorPath, sha256: priorSha } });
  // Back at the review with the code as that impact review passed it: it stands, as a full review would.
  writeFileSync(f.stateFile, JSON.stringify({ ...after, stage: "code_review" }));
  const again = Bun.spawnSync([process.execPath, join(scripts, "workflow-runner.ts"), "resume", "--run-dir", f.dir], { env: { ...process.env, ORCA_ADE_BIN: join(f.dir, "orca"), ORCA_WORKFLOW_QUOTA_FILE: join(f.dir, "quota.json") } });
  expect(again.stdout.toString(), again.stderr.toString()).toContain('"event":"code_review_carried"');
  // Without the earlier review it rests on, it no longer stands.
  const back = JSON.parse(readFileSync(f.stateFile, "utf8"));
  writeFileSync(f.stateFile, JSON.stringify({ ...back, stage: "code_review" }));
  writeFileSync(priorPath, readFileSync(priorPath, "utf8") + " ");
  const broken = Bun.spawnSync([process.execPath, join(scripts, "workflow-runner.ts"), "resume", "--run-dir", f.dir], { env: { ...process.env, ORCA_ADE_BIN: join(f.dir, "orca"), ORCA_WORKFLOW_QUOTA_FILE: join(f.dir, "quota.json") } });
  expect(broken.stdout.toString() + broken.stderr.toString()).not.toContain('"event":"code_review_carried"');
});

test("incremental CR includes a new file added during the shared review task", () => {
  const f = fixture(), { reviewScope } = installAcceptedScope(f);
  writeFileSync(join(f.repo, "new.js"), "module.exports = { safe: true };\n");
  const finalTree = worktreeTree(f.repo, f.dir), expanded = { ...reviewScope, files: ["app.js", "new.js"] };
  const p = f.run({ review_tree: finalTree, review_scope: expanded, blocking_count: 0, findings: [],
    reviews: f.reviews().map(review => review.status === "completed" ? { ...review, review_tree: finalTree, review_scope: expanded } : review) });
  expect(p.stdout.toString() + p.stderr.toString()).toContain('"event":"accepted","stage":"code_review","outcome":"pass"');
  const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
  expect(JSON.parse(readFileSync(state.artifacts.code_review.path, "utf8")).review_scope.files).toEqual(["app.js", "new.js"]);
});

test("Agent may exclude a changed auxiliary file from the incremental review surface", () => {
  const f = fixture(), { reviewScope } = installAcceptedScope(f);
  writeFileSync(join(f.repo, "auxiliary.txt"), "Agent judged unrelated to this repair\n");
  const finalTree = worktreeTree(f.repo, f.dir);
  const p = f.run({ review_tree: finalTree, review_scope: reviewScope, blocking_count: 0, findings: [],
    reviews: f.reviews().map(review => review.status === "completed" ? { ...review, review_tree: finalTree, review_scope: reviewScope } : review) });
  expect(p.stdout.toString(), p.stderr.toString()).toContain('"event":"accepted","stage":"code_review","outcome":"pass"');
  const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
  expect(JSON.parse(readFileSync(state.artifacts.code_review.path, "utf8")).review_scope.files).toEqual(["app.js"]);
});

for (const kind of ["unknown baseline", "missing changed file", "provider scope differs", "prior report changed", "prior never accepted"] as const) {
  test(`incremental CR refuses ${kind}`, () => {
    const f = fixture(), prior = installAcceptedScope(f), scope = structuredClone(prior.reviewScope);
    const reviews: any[] = f.reviews().map(review => review.status === "completed" ? { ...review, review_scope: structuredClone(scope) } : review);
    if (kind === "unknown baseline") scope.base_tree = "unknown-version";
    if (kind === "missing changed file") scope.files = [];
    if (kind === "provider scope differs") reviews[0].review_scope.files = [];
    if (kind === "prior report changed") writeFileSync(prior.priorPath, "modified prior receipt");
    if (kind === "prior never accepted") {
      const state = JSON.parse(readFileSync(f.stateFile, "utf8")); state.history = [];
      writeFileSync(f.stateFile, JSON.stringify(state));
    }
    const p = f.run({ review_tree: f.reviewed, review_scope: scope, blocking_count: 0, findings: [], reviews });
    expect(p.stdout.toString(), p.stderr.toString()).toContain('"event":"handoff_sent_back","stage":"code_review"');
    expect(JSON.parse(readFileSync(f.stateFile, "utf8")).stage).toBe("code_review");
  });
}

test("incremental report record can replay after record-before-transition restart",()=>{
 const f=fixture(true), scope=installAcceptedScope(f), raw=join(f.dir,"codex-raw.txt"), file=join(f.dir,"incremental-replay.json");
 writeFileSync(file,JSON.stringify({review_tree:f.reviewed,diff_sha256:f.ctl("diff-sha").stdout.toString().trim(),blocking_count:0,findings:[],reviews:[{source:"codex",review_id:"current:codex",path:raw,sha256:createHash("sha256").update(readFileSync(raw)).digest("hex")}],unavailable:[{source:"claude",reason:"fixture unavailable"}],review_scope:{...scope.reviewScope,prior:{path:scope.priorPath,sha256:scope.priorSha,tree:f.started}}}));
 const first=f.ctl("record","--artifact","code_review","--file",file);expect(first.exitCode,first.stderr.toString()).toBe(0);
 const p=f.ctl("record","--artifact","code_review","--file",file);

 expect(p.exitCode,p.stderr.toString()).toBe(0);
 expect(f.ctl("transition","--outcome","pass").exitCode).toBe(0);
});

test("public CR full pass refuses an explicitly incremental provider scope",()=>{
 const f=fixture(false),raw=join(f.dir,"codex-raw.txt"),file=join(f.dir,"full-contradiction.json");
 writeFileSync(file,JSON.stringify({review_tree:f.reviewed,diff_sha256:f.ctl("diff-sha").stdout.toString().trim(),blocking_count:0,findings:[],review_scope:{mode:"full"},reviews:[{source:"codex",review_id:"current:codex",path:raw,sha256:createHash("sha256").update(readFileSync(raw)).digest("hex"),review_scope:{mode:"incremental",base_tree:f.started,files:["app.js"]}}],unavailable:[{source:"claude",reason:"fixture unavailable"}]}));
 expect(f.ctl("record","--artifact","code_review","--file",file).exitCode).toBe(0);
 const p=f.ctl("transition","--outcome","pass");
 expect(p.exitCode,p.stdout.toString()+p.stderr.toString()).toBe(1);
 expect(JSON.parse(readFileSync(f.stateFile,"utf8")).stage).toBe("code_review");
});

test("public CR full pass refuses explicit provider version contradiction",()=>{
 const f=fixture(false),raw=join(f.dir,"codex-raw.txt"),file=join(f.dir,"full-contradiction.json");
 writeFileSync(file,JSON.stringify({review_tree:f.reviewed,diff_sha256:f.ctl("diff-sha").stdout.toString().trim(),blocking_count:0,findings:[],review_scope:{mode:"full"},reviews:[{source:"codex",review_id:"current:codex",path:raw,sha256:createHash("sha256").update(readFileSync(raw)).digest("hex"),review_scope:{mode:"full"},review_tree:"4b825dc642cb6eb9a060e54bf8d69288fbee4904"}],unavailable:[{source:"claude",reason:"fixture unavailable"}]}));
 expect(f.ctl("record","--artifact","code_review","--file",file).exitCode).toBe(0);
 const p=f.ctl("transition","--outcome","pass");
 expect(p.exitCode,p.stdout.toString()+p.stderr.toString()).toBe(1);
 expect(JSON.parse(readFileSync(f.stateFile,"utf8")).stage).toBe("code_review");
});

test("in a mode whose later rounds are one reviewer's, the repair is accepted on that one reviewer's reading of the final code", () => {
  const withMode = (later: boolean) => {
    const f = fixture(), state = JSON.parse(readFileSync(f.stateFile, "utf8"));
    if (later) state.development_profile = { omit_stages: ["spec_review", "plan_review", "e2e_verify", "docs_update", "docs_review"], workflow_sha256: state.workflow_sha256, code_review: { later_rounds: "one_reviewer" } };
    writeFileSync(f.stateFile, JSON.stringify(state));
    const raw = join(f.dir, "codex-raw.txt"), first = join(f.dir, "claude-first-round.txt");
    writeFileSync(first, "first round: one high finding, since repaired\n");
    // Codex read the repaired code; Claude took part only in the first round, on the code as it was then.
    const both = (claude: object) => [{ source: "codex", status: "completed", evidence: raw, review_tree: f.reviewed }, { source: "claude", status: "completed", evidence: first, ...claude }];
    return { f, both };
  };
  // Ordinarily every provider must have read the final code.
  const strict = withMode(false);
  const refused = strict.f.run({ review_tree: strict.f.reviewed, blocking_count: 0, findings: [], reviews: strict.both({ review_tree: strict.f.started, rounds: "first" }) });
  expect(refused.stdout.toString() + refused.stderr.toString()).toContain("every completed provider must identify the same final reviewed version");
  // In that mode the first-round receipt stands, named for what it is.
  const fast = withMode(true);
  const accepted = fast.f.run({ review_tree: fast.f.reviewed, blocking_count: 0, findings: [], reviews: fast.both({ review_tree: fast.f.started, rounds: "first" }) });
  expect(accepted.stdout.toString(), accepted.stderr.toString()).toContain('"event":"accepted","stage":"code_review","outcome":"pass"');
  const state = JSON.parse(readFileSync(fast.f.stateFile, "utf8")), report = JSON.parse(readFileSync(state.artifacts.code_review.path, "utf8"));
  expect(report.review_tree).toBe(fast.f.reviewed);
  expect(report.reviews.map((item: any) => [item.source, item.review_tree, item.rounds])).toEqual([["codex", fast.f.reviewed, undefined], ["claude", fast.f.started, "first"]]);
  // A receipt on the old code that does not say it is the first round's is still refused,
  const unmarked = withMode(true);
  const unmarkedRun = unmarked.f.run({ review_tree: unmarked.f.reviewed, blocking_count: 0, findings: [], reviews: unmarked.both({ review_tree: unmarked.f.started }) });
  expect(unmarkedRun.stdout.toString() + unmarkedRun.stderr.toString()).toContain("or the version it read in the first round with");
  // and so is a repair no provider read.
  const unread = withMode(true);
  const unreadRun = unread.f.run({ review_tree: unread.f.reviewed, blocking_count: 0, findings: [], reviews: [{ source: "codex", status: "completed", evidence: join(unread.f.dir, "codex-raw.txt"), review_tree: unread.f.started, rounds: "first" },
    { source: "claude", status: "completed", evidence: join(unread.f.dir, "claude-first-round.txt"), review_tree: unread.f.started, rounds: "first" }] });
  expect(unreadRun.stdout.toString() + unreadRun.stderr.toString()).toContain("the repairs were reviewed by no provider");
}, 300_000);

test("author closure remains a valid baseline for a later incremental review and its recursive evidence", () => {
  const f = fixture();
  const first = { review_tree: f.started, blocking_count: 0, findings: [{ severity: "low", file: "app.js", summary: "contained repair" }],
    reviews: f.reviews().map(item => item.status === "completed" ? { ...item, review_tree: f.started } : item) };
  const closure = { review_sha256: createHash("sha256").update(JSON.stringify(first)).digest("hex"), base_tree: f.started,
    scope_unchanged: true, fixes: [{ finding: 0, files: ["app.js"] }], validation: "affected test passed" };
  const initial = f.run(first, false, "pass", undefined, closure);
  expect(initial.stdout.toString(), initial.stderr.toString()).toContain('"stage":"code_review","outcome":"pass"');
  const state = JSON.parse(readFileSync(f.stateFile, "utf8")), prior = state.accepted_code_review;
  expect(prior.tree).toBe(f.reviewed);
  expect(JSON.parse(readFileSync(prior.path, "utf8")).review_tree).toBe(f.started);
  state.stage = "code_review"; writeFileSync(f.stateFile, JSON.stringify(state));
  writeFileSync(join(f.repo, "app.js"), "module.exports = { safe: true, next: true };\n");
  writeFileSync(join(f.dir, "scope.json"), JSON.stringify({ reason: "bug_fix", key: "later-fix", acs: [], modules: ["app"], docs: false,
    why: "local follow-up", paths: ["app.js"], files: ["app.js"], base: f.reviewed, previous: { code_review: prior.path } }));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ stage: "code_review", task: "task_review", terminal: "term_rd", phase: "dispatched",
    started_tree: f.reviewed, handoff: join(f.dir, "handoff.json"), dispatch_receipt: join(f.dir, "receipt.json"), sent_at: new Date().toISOString() }));
  const final = worktreeTree(f.repo, f.dir), scope = { mode: "incremental", base_tree: f.reviewed, files: ["app.js"] };
  const result = f.run({ review_tree: final, review_scope: scope, blocking_count: 0, findings: [],
    reviews: f.reviews().map(item => item.status === "completed" ? { ...item, review_tree: final, review_scope: scope } : item) });
  expect(result.stdout.toString(), result.stderr.toString()).toContain('"stage":"code_review","outcome":"pass"');
  const after = JSON.parse(readFileSync(f.stateFile, "utf8")), entry = after.artifacts.code_review;
  const combined = readAcceptedReview(entry.path, entry.sha256);
  expect(combined.review_scope).toMatchObject({ mode: "incremental", prior: { tree: f.reviewed, path: prior.path } });
});

test("an interrupted worker-review archive write can retry the same handoff without a poisoned final receipt", () => {
  const f = fixture(), preload = join(f.dir, "interrupt-archive.ts"), marker = join(f.dir, "archive-write-interrupted");
  const pendingPath = join(f.dir, "runner-pending.json"), pending = readFileSync(pendingPath);
  writeFileSync(preload, `import { mock } from "bun:test";
import * as fs from "node:fs";
const write = fs.writeFileSync;
mock.module("node:fs", () => ({ ...fs, writeFileSync(path, data, options) {
  if (String(path).includes("/reviews/worker-") && !fs.existsSync(${JSON.stringify(marker)})) {
    write(${JSON.stringify(marker)}, "interrupted");
    write(path, Buffer.from(data).subarray(0, 5), options);
    throw new Error("fixture archive write interruption");
  }
  return write(path, data, options);
} }));
`);
  const report = { review_tree: f.started, blocking_count: 0, findings: [{ severity: "low", file: "app.js" }],
    reviews: f.reviews().map(item => item.status === "completed" ? { ...item, review_tree: f.started } : item) };
  const closure = { review_sha256: createHash("sha256").update(JSON.stringify(report)).digest("hex"), base_tree: f.started,
    scope_unchanged: true, fixes: [{ finding: 0, files: ["app.js"] }], validation: "affected test passed" };
  const interrupted = f.run(report, false, "pass", undefined, closure, preload);
  expect(existsSync(marker), interrupted.stderr.toString()).toBe(true);
  expect(interrupted.stdout.toString()).toContain('"event":"handoff_sent_back"');
  writeFileSync(pendingPath, pending);
  const retry = f.run(report, false, "pass", undefined, closure);
  expect(retry.stdout.toString(), retry.stderr.toString()).toContain('"stage":"code_review","outcome":"pass"');
  const state = JSON.parse(readFileSync(f.stateFile, "utf8")), entry = state.artifacts.code_review;
  const accepted = readAcceptedReview(entry.path, entry.sha256);
  expect(accepted.coverage_tree).toBe(f.reviewed);
  writeFileSync(accepted.nonblocking_followup.review.path, "corrupted archived evidence");
  expect(() => readAcceptedReview(entry.path, entry.sha256)).toThrow();
});
