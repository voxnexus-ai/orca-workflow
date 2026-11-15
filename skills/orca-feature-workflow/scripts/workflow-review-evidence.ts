// A repeated CR combines accepted coverage with fresh review of the affected change.
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { verifyReviewFollowup } from "./workflow-review-followup";
import { carryOntoMain } from "./workflow-git";
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
// A receipt keeps the independently read tree distinct from an accepted author closure's coverage.
export function reviewCoverageTree(report: any): string {
  const followup = report.nonblocking_followup;
  return followup?.independent_review === false && followup.reviewed_tree === report.review_tree &&
    typeof report.coverage_tree === "string" && report.coverage_tree ? report.coverage_tree : report.review_tree;
}
export function readAcceptedReview(path: string, digest: string, seen = new Set<string>()): any {
  if (seen.has(path)) throw new Error("code-review coverage has a cycle");
  seen.add(path);
  const bytes = readFileSync(path);
  if (sha(bytes) !== digest) throw new Error("the accepted prior code review changed");
  const report = JSON.parse(bytes.toString());
  if (report.blocking_count !== 0 || typeof report.review_tree !== "string" || !report.review_tree ||
      !Array.isArray(report.reviews) || !report.reviews.length) throw new Error("the prior review has no successful code coverage");
  for (const provider of report.reviews)
    if (typeof provider.path !== "string" || sha(readFileSync(provider.path)) !== provider.sha256)
      throw new Error("the prior reviewer raw evidence changed or disappeared");
  if (report.nonblocking_followup) {
    const followup = report.nonblocking_followup;
    if (followup.independent_review !== false || !report.coverage_tree) throw new Error("the author closure has no bound coverage version");
    const paths = followup.paths ?? followup.fixes?.flatMap((item: any) => item.files);
    if (!Array.isArray(paths)) throw new Error("the author closure has no affected files");
    verifyReviewFollowup(followup.review, report.review_tree, paths, { review_sha256: followup.review?.sha256,
      base_tree: followup.reviewed_tree, scope_unchanged: true, fixes: followup.fixes, validation: followup.validation });
  }
  if (report.review_scope?.mode === "incremental") {
    const prior = report.review_scope.prior;
    if (!prior?.path || !prior?.sha256 || !prior?.tree || !report.review_scope.base_tree)
      throw new Error("the prior incremental review has no bound coverage source");
    const earlier = readAcceptedReview(prior.path, prior.sha256, seen);
    if (reviewCoverageTree(earlier) !== prior.tree) throw new Error("the prior coverage source reviewed another tree");
  }
  return report;
}

// Verify that a main sync carried exactly the accepted review's tree to this round's base.
export function acceptedReviewBase(wt: string, reviewed: string, base: string, carryFile: string, mainSyncFile: string): boolean {
  if (reviewed === base) return true;
  try {
    const history: Array<{ from: string; to: string; forked: string; main: string }> =
      existsSync(carryFile) ? JSON.parse(readFileSync(carryFile, "utf8")) : [];
    const reached = new Set([reviewed]), pending = [reviewed];
    while (pending.length) {
      const from = pending.shift()!;
      for (const item of history.filter(item => item.from === from && !reached.has(item.to))) {
        try {
          if (carryOntoMain(wt, from, item.forked, item.main) !== item.to) continue;
        } catch { continue; }
        if (item.to === base) return true;
        reached.add(item.to);
        pending.push(item.to);
      }
    }
    // Older Runs did not record the carry. Their main-sync record and merge parents still prove it.
    const sync = JSON.parse(readFileSync(mainSyncFile, "utf8"));
    if (!["synced", "conflict"].includes(sync.result) || !/^[0-9a-f]{40}$/.test(sync.main)) return false;
    const git = (...argv: string[]) => Bun.spawnSync(["git", "-C", wt, ...argv], { stdout: "pipe", stderr: "pipe" });
    const merges = git("rev-list", "--parents", "--merges", "HEAD");
    if (merges.exitCode !== 0) return false;
    for (const line of merges.stdout.toString().trim().split("\n")) {
      const [, ...parents] = line.split(" ");
      if (parents.length !== 2 || !parents.includes(sync.main)) continue;
      const other = parents.find(parent => parent !== sync.main);
      if (!other) continue;
      const forked = git("merge-base", other, sync.main);
      if (forked.exitCode === 0 && carryOntoMain(wt, reviewed, forked.stdout.toString().trim(), sync.main) === base) return true;
    }
  } catch { /* No verifiable carry: use a full review. */ }
  return false;
}
