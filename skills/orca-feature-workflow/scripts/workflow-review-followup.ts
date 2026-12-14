// Records the author's closure of nonblocking findings without claiming a new independent review.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export type ReviewFollowup = { review_sha256: string; base_tree: string; scope_unchanged: true;
  fixes: Array<{ finding: number; files: string[] }>; validation: string | Array<string | Record<string, unknown>> };

function normalizeValidation(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!Array.isArray(value)) return "";
  const entries: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim()) entries.push(entry.trim());
    else if (entry && typeof entry === "object" && !Array.isArray(entry) && Object.keys(entry).length) entries.push(JSON.stringify(entry));
    else return "";
  }
  return entries.join("; ");
}

export function verifyReviewFollowup(review: { path: string; sha256: string }, baseline: string, changed: string[], claim: ReviewFollowup) {
  const refuse = (): never => { throw new Error("review_followup must identify only medium/low fixes from the unchanged passing review, all changed files and affected validation"); };
  const bytes = readFileSync(review.path), report = JSON.parse(bytes.toString());
  const validation = normalizeValidation(claim?.validation);
  if (createHash("sha256").update(bytes).digest("hex") !== review.sha256 || claim?.review_sha256 !== review.sha256 ||
    claim?.base_tree !== baseline || report.review_tree !== baseline || claim.scope_unchanged !== true ||
    !validation || report.blocking_count !== 0 || !Array.isArray(report.findings) || !report.findings.length ||
    report.findings.some((item: any) => item?.kind !== "documentation" && !["medium", "low"].includes(String(item?.severity).toLowerCase())) ||
    !Array.isArray(claim.fixes) || !claim.fixes.length) refuse();
  const covered = new Set<string>();
  for (const fix of claim.fixes) {
    if (!Number.isInteger(fix.finding) || fix.finding < 0 || fix.finding >= report.findings.length || !Array.isArray(fix.files) || !fix.files.length) refuse();
    if (report.findings[fix.finding]?.kind === "documentation") refuse();
    for (const file of fix.files) { if (typeof file !== "string" || !changed.includes(file)) refuse(); covered.add(file); }
  }
  if (changed.some(path => !covered.has(path))) refuse();
  return { paths: [...new Set(changed)], reason: "medium/low fixes closed by the author with affected validation; no new independent review", reviewed_tree: baseline, review: { ...review }, independent_review: false, fixes: claim.fixes, validation };
}
