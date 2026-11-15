// Evidence for closing a TR verdict. This module never runs tests or changes review receipts.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { codeChanges } from "./workflow-git";
import { verifyWorkerTests } from "./workflow-worker-verification";

type Evidence = { path: string; sha256: string };
const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const refuse = (reason: string): never => { throw new Error(`TR_Recovery: ${reason}`); };

export function readTRReport(entry: Evidence) {
  if (!existsSync(entry.path) || digest(entry.path) !== entry.sha256) refuse("the TR report is missing or changed");
  const report = JSON.parse(readFileSync(entry.path, "utf8"));
  if (!["pass", "supplement", "external_block"].includes(report.outcome) || !String(report.reviewed_tree ?? "").trim())
    refuse("the TR report needs its outcome and reviewed delivery version");
  if (!Array.isArray(report.gaps)) refuse("the TR report must list its gaps");
  const ids = new Set<string>();
  for (const gap of report.gaps) {
    if (typeof gap.id !== "string" || !gap.id.trim() || ids.has(gap.id)) refuse("TR gaps need distinct nonempty IDs");
    if (!["material", "unit_test", "scenario", "product"].includes(gap.kind) ||
        !String(gap.description ?? "").trim() || !String(gap.required_evidence ?? "").trim())
      refuse("each TR gap needs its type, concrete description and required evidence");
    ids.add(gap.id);
  }
  if (report.outcome === "supplement" && !ids.size) refuse("supplement needs a concrete gap list");
  if (report.outcome === "pass" && ids.size) refuse("pass cannot retain unresolved acceptance gaps; put nonblocking suggestions in findings or notes");
  return report;
}

export function verifyTRRecovery(path: string, context: {
  trReport: Evidence; tree: string | undefined; worktree?: string;
  unitResults?: string | { path: string; sha256?: string };
}) {
  const tr = readTRReport(context.trReport);
  if (tr.outcome !== "supplement") refuse("recovery must answer the current supplement verdict");
  const report = JSON.parse(readFileSync(path, "utf8"));
  if (report.tr_report_sha256 !== context.trReport.sha256) refuse("the recovery answers another TR verdict");
  if (!context.tree || report.tree_sha256 !== context.tree) refuse("recovery must bind the current delivery version");
  if (!Array.isArray(report.gaps) || report.gaps.length !== tr.gaps.length) refuse("close every TR gap exactly once");
  const remaining = new Set<string>(tr.gaps.map((gap: any) => gap.id));
  for (const gap of report.gaps) {
    if (!remaining.delete(gap.id) || gap.status !== "closed" || !String(gap.explanation ?? "").trim())
      refuse("every TR gap must be closed once with a concrete explanation");
    if (typeof gap.evidence !== "string" || !isAbsolute(gap.evidence) || !existsSync(gap.evidence) ||
        digest(gap.evidence) !== gap.evidence_sha256) refuse("gap evidence is missing or changed");
  }
  // Documentation-only changes do not invalidate the existing product checks.
  const changed = tr.reviewed_tree === context.tree ? [] : context.worktree
    ? codeChanges(context.worktree, tr.reviewed_tree, context.tree,
      file => existsSync(resolve(context.worktree!, file)) ? readFileSync(resolve(context.worktree!, file)) : undefined)
    : ["delivery version changed"];
  // The responsible Agent decides whether its repair invalidates earlier evidence.
  if (context.unitResults) {
    const unit = typeof context.unitResults === "string" ? { path: context.unitResults } : context.unitResults;
    if (unit.sha256 && digest(unit.path) !== unit.sha256) refuse("worker test report changed");
    verifyWorkerTests(unit.path, context.tree, undefined, context.worktree);
  }
  return { ...report, changed_code: changed.length > 0 };
}
