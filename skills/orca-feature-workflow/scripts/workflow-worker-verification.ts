// Checks worker-produced test evidence. This module never starts a project command.
import { existsSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { codeChanges } from "./workflow-git";

// Two versions whose difference is documents only: what ran on one ran on the other.
export function sameCode(worktree: string | undefined, from: string, to: string) {
  if (from === to) return true;
  if (!worktree || !/^[0-9a-f]{40,64}$/.test(from) || !/^[0-9a-f]{40,64}$/.test(to)) return false; // a version, never an option for git
  try { return !codeChanges(worktree, from, to, file => existsSync(resolve(worktree, file)) ? readFileSync(resolve(worktree, file)) : undefined).length; }
  catch { return false; }
}

export function verifyWorkerTests(path: string, tree: string | undefined, legacy?: { path: string; sha256: string; tree?: string }, worktree?: string) {
  const report = JSON.parse(readFileSync(path, "utf8"));
  const refuse = (reason: string): never => { throw new Error(`unit_results: ${reason}`); };
  if (!report.checks && tree && legacy?.path === path && legacy.tree === tree &&
      createHash("sha256").update(readFileSync(path)).digest("hex") === legacy.sha256 &&
      report.exit_code === 0 && report.failed_tests === 0 && Number.isInteger(report.tests_run) && report.tests_run > 0)
    return { ...report, tree_sha256: tree, legacy_bound_evidence: true };
  if (!tree || report.tree_sha256 !== tree) refuse("verification applicability must bind the current delivery tree");
  if (report.exit_code !== 0 || report.failed_tests !== 0) refuse("the delivery verification has failures or no successful exit code");
  if (!Array.isArray(report.checks) || !report.checks.length) refuse("list the checks and their raw evidence");
  for (const check of report.checks) {
    if (!["fresh", "carried"].includes(check.status)) refuse("failed or unverified checks cannot be presented as passed; report the gap to the coordinator");
    if (!String(check.command ?? "").trim() || !String(check.cwd ?? "").trim() || !String(check.tested_tree ?? "").trim()) refuse("each check needs command, cwd and the original tested version");
    if (check.exit_code !== 0 || check.failed_tests !== 0 || !Number.isInteger(check.tests_run) || check.tests_run <= 0) refuse("each passed check must have exit zero, zero failures and actual tests run");
    if (check.status === "fresh" && !sameCode(worktree, check.tested_tree, tree!)) refuse("a fresh check tested a version whose code differs from the current delivery");
    if (check.status === "carried" && (!String(check.source ?? "").trim() || !String(check.applicability ?? "").trim())) refuse("carried evidence needs its original source and an input/dependency/contract applicability explanation");
    if (typeof check.evidence !== "string" || !existsSync(check.evidence)) refuse("raw test evidence is missing");
    if (!statSync(check.evidence).isFile()) refuse(`evidence must name the raw log file, not a directory: ${check.evidence}`);
    if (createHash("sha256").update(readFileSync(check.evidence)).digest("hex") !== check.evidence_sha256) refuse("raw test evidence changed or its digest is missing");
  }
  const fresh = report.checks.filter((check: any) => check.status === "fresh").reduce((sum: number, check: any) => sum + check.tests_run, 0);
  if (report.tests_run !== fresh) refuse("aggregate tests_run must count only freshly executed checks; carried tests keep their original counts separately");
  return report;
}
