import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { verifyWorkerTests } from "../scripts/workflow-worker-verification";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "worker-verification-"));
  const log = join(dir, "tests.log"), file = join(dir, "unit.json");
  writeFileSync(log, "1 tests passed, 0 failed\n");
  const report = { tree_sha256: "current-tree", exit_code: 0, failed_tests: 0, tests_run: 1,
    checks: [{ status: "fresh", command: "node --test", cwd: dir, tested_tree: "current-tree", exit_code: 0, failed_tests: 0, tests_run: 1,
      evidence: log, evidence_sha256: createHash("sha256").update(readFileSync(log)).digest("hex") }] };
  const save = () => { writeFileSync(file, JSON.stringify(report)); return file; };
  return { dir, file, log, report, save };
}
test("worker test evidence is bound to current delivery without executing a command", () => {
  const f = fixture();
  f.report.checks[0].command = "touch /must-not-execute-project-tests";
  expect(verifyWorkerTests(f.save(), "current-tree").tests_run).toBe(1);
});
for (const kind of ["stale tree", "failed", "no tests", "modified raw log", "missing raw log"] as const) {
  test(`worker verification refuses ${kind}`, () => {
    const f = fixture();
    if (kind === "stale tree") f.report.tree_sha256 = "old-tree";
    if (kind === "failed") f.report.checks[0].failed_tests = 1;
    if (kind === "no tests") f.report.checks[0].tests_run = 0;
    if (kind === "modified raw log") writeFileSync(f.log, "different evidence");
    if (kind === "missing raw log") f.report.checks[0].evidence = join(f.dir, "absent.log");
    expect(() => verifyWorkerTests(f.save(), "current-tree")).toThrow();
  });
}
test("unchanged checks retain their original version and explicit applicability", () => {
  const f = fixture(), check: any = f.report.checks[0];
  f.report.tests_run = 0;
  check.status = "carried"; check.tested_tree = "original-tree";
  check.source = "prior-Task/report.json";
  check.applicability = "Code, tests, dependencies, build inputs and interface contract for this check are unchanged; current change affects another module.";
  expect(verifyWorkerTests(f.save(), "current-tree").checks[0].tested_tree).toBe("original-tree");
  delete check.applicability;
  expect(() => verifyWorkerTests(f.save(), "current-tree")).toThrow();
});

test("carried tests cannot be counted as freshly executed in the aggregate", () => {
  const f = fixture(), check: any = f.report.checks[0];
  check.status = "carried"; check.tested_tree = "original-tree";
  check.source = "prior-Task/report.json"; check.applicability = "Inputs and dependencies unchanged";
  expect(() => verifyWorkerTests(f.save(), "current-tree")).toThrow();
});

test("a fresh check run before only documents changed still covers the current delivery", () => {
  const f = fixture(), repo = join(f.dir, "repo");
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe" }).stdout.toString().trim();
  Bun.spawnSync(["git", "init", "-q", repo]);
  const tree = (files: Record<string, string>) => { for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text); git("add", "-A"); return git("write-tree"); };
  const tested = tree({ "app.js": "one\n", "TODO.md": "- a\n" });
  mkdirSync(join(repo, "docs", "assets"), { recursive: true });
  const docsOnly = tree({ "TODO.md": "- a\n- b\n", "docs/assets/generator.py": "document generator\n", "docs/assets/map.svg": "document diagram\n" });
  const codeToo = tree({ "app.js": "two\n" });
  f.report.checks[0].tested_tree = tested;
  f.report.tree_sha256 = docsOnly;
  expect(verifyWorkerTests(f.save(), docsOnly, undefined, repo).tests_run).toBe(1);
  f.report.tree_sha256 = codeToo;
  expect(() => verifyWorkerTests(f.save(), codeToo, undefined, repo)).toThrow("code differs");
  // Without the repository the versions cannot be compared, so only the exact version counts.
  f.report.tree_sha256 = docsOnly;
  expect(() => verifyWorkerTests(f.save(), docsOnly)).toThrow("code differs");
});

test("legacy recovery lets the Agent reuse evidence despite a changed version and still verifies supplied logs", async () => {
  const { verifyTRRecovery } = await import("../scripts/workflow-tr-recovery");
  const f = fixture(), tr = join(f.dir, "tr.json"), recovery = join(f.dir, "recovery.json"), rationale = join(f.dir, "applicability.txt");
  writeFileSync(rationale, "Agent checked applicability");
  writeFileSync(tr, JSON.stringify({ outcome: "supplement", reviewed_tree: "prior-tree",
    gaps: [{ id: "gap1", kind: "material", description: "missing rationale", required_evidence: "explain applicability" }] }));
  const entry = { path: tr, sha256: createHash("sha256").update(readFileSync(tr)).digest("hex") };
  writeFileSync(recovery, JSON.stringify({ tree_sha256: "current-tree", tr_report_sha256: entry.sha256,
    gaps: [{ id: "gap1", status: "closed", explanation: "Agent determined the existing evidence is applicable", evidence: rationale,
      evidence_sha256: createHash("sha256").update(readFileSync(rationale)).digest("hex") }] }));
  expect(verifyTRRecovery(recovery, { trReport: entry, tree: "current-tree" }).changed_code).toBe(true);
  const supplied = f.save();
  writeFileSync(f.log, "tampered original log");
  expect(() => verifyTRRecovery(recovery, { trReport: entry, tree: "current-tree", unitResults: supplied })).toThrow("raw test evidence changed");
});
