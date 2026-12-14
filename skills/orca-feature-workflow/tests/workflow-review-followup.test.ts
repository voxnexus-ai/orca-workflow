import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as followups from "../scripts/workflow-review-followup";

test("medium and low repairs close without another review while keeping the actual reviewed version", () => {
  const dir = mkdtempSync(join(tmpdir(), "review-followup-")), path = join(dir, "review.json");
  writeFileSync(path, JSON.stringify({ review_tree: "reviewed", blocking_count: 0,
    findings: [{ severity: "medium", file: "one" }, { severity: "low", file: "two" }] }));
  const review = { path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
  const claim = { review_sha256: review.sha256, base_tree: "reviewed", scope_unchanged: true,
    fixes: [{ finding: 0, files: ["one", "helper"] }, { finding: 1, files: ["two"] }], validation: "affected checks passed; original evidence retained" };
  expect(typeof (followups as any).verifyReviewFollowup).toBe("function");
  const accepted = (followups as any).verifyReviewFollowup(review, "reviewed", ["one", "helper", "two"], claim);
  expect(accepted).toMatchObject({ reviewed_tree: "reviewed", independent_review: false, validation: claim.validation });
  const scope = ["one", "helper", "two"];
  const structured = { ...claim, scope_unchanged: true as const, validation: ["focused check passed", { command: "bun test helper.test.ts", failures: 0 }] };
  expect(followups.verifyReviewFollowup(review, "reviewed", scope, structured).validation)
    .toBe('focused check passed; {"command":"bun test helper.test.ts","failures":0}');
  for (const validation of [[], [null], [""], [{}], 1]) {
    expect(() => followups.verifyReviewFollowup(review, "reviewed", scope, { ...structured, validation } as followups.ReviewFollowup))
      .toThrow("must identify only medium/low fixes");
  }
  for (const invalid of [{ ...claim, scope_unchanged: false }, { ...claim, review_sha256: "another" },
    { ...claim, fixes: [{ finding: 9, files: ["one", "helper", "two"] }] }, { ...claim, fixes: [{ finding: 0, files: ["one"] }] }]) {
    expect(() => (followups as any).verifyReviewFollowup(review, "reviewed", ["one", "helper", "two"], invalid)).toThrow();
  }
  for (const severity of ["high", "critical", "unknown"]) {
    writeFileSync(path, JSON.stringify({ review_tree: "reviewed", blocking_count: 0, findings: [{ severity, file: "one" }] }));
    const entry = { path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
    expect(() => (followups as any).verifyReviewFollowup(entry, "reviewed", ["one"], { ...claim, review_sha256: entry.sha256,
      fixes: [{ finding: 0, files: ["one"] }] })).toThrow();
  }
  // The reviewer's explicit role classification stands: an out-of-scope document comment is not a code blocker.
  writeFileSync(path, JSON.stringify({ review_tree: "reviewed", blocking_count: 0,
    findings: [{ kind: "documentation", severity: "high", file: "reference" }, { severity: "low", file: "one" }] }));
  const mixed = { path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
  expect(() => followups.verifyReviewFollowup(mixed, "reviewed", ["one"], { ...claim, scope_unchanged: true, review_sha256: mixed.sha256,
    fixes: [{ finding: 1, files: ["one"] }] })).not.toThrow();
});
