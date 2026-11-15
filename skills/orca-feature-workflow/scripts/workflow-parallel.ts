import { ownsPath, type WorkPackages } from "./workflow-work-packages";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { resolve } from "node:path";
import { homedir } from "node:os";

export function prepareGradleWrappers(repo: string, controller = resolve(homedir(), ".local/share/build-tools/gradle-build-control.py")) {
  if (!existsSync(controller)) return;
  const result = spawnSync("python3", [controller, "install", "--best-effort", repo], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Gradle wrapper setup failed: ${result.stderr || result.error?.message}`);
}

// failed: stopped until the coordinator redoes the package (resume --redo-package), which puts it back to pending.
export type WorkPhase = "pending" | "dispatching" | "dispatched" | "completed" | "failed";
export type WorkProgress = { id: string; phase: WorkPhase; handoff: string; task_file: string; task?: string; terminal?: string; dispatch_receipt?: string; agent?: "claude" | "codex"; model?: string; quota_checked_at?: number; sent_at?: string; completed_at?: string; failure?: string; redo_reason?: string };
export type ParallelProgress = { plan_sha256: string; packages: Record<string, WorkProgress>; baseline_dirty: Record<string, string>; ownership_verified_at?: string; outside_changes?: string[] };

function gitPaths(repo: string, args: string[]) {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "buffer" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString("utf8").split("\0").filter(Boolean);
}
export function dirtyFingerprints(repo: string) {
  const paths = new Set([...gitPaths(repo, ["diff", "--name-only", "-z", "HEAD", "--"]), ...gitPaths(repo, ["ls-files", "--others", "--exclude-standard", "-z"])]);
  const fingerprints: Record<string, string> = {};
  for (const name of paths) {
    const path = resolve(repo, name);
    if (!existsSync(path)) { fingerprints[name] = "<deleted>"; continue; }
    const stat = lstatSync(path);
    const contents = stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path);
    fingerprints[name] = createHash("sha256").update(contents).digest("hex");
  }
  return fingerprints;
}
// Paths no package owns that changed (or were removed) during the parallel work. They may come from
// anyone sharing the worktree (the user, the coordinator), so they are reported, not refused: the
// integration worker checks them and the code review covers the whole change anyway.
export function changesOutsidePackages(plan: WorkPackages, baseline: Record<string, string>, repo: string) {
  const current = dirtyFingerprints(repo);
  const owned = plan.tasks.flatMap(task => task.owned_paths);
  const outside: string[] = [];
  for (const [name, fingerprint] of Object.entries(current)) {
    if (!owned.some(path => ownsPath(path, name)) && baseline[name] !== fingerprint) outside.push(name);
  }
  for (const name of Object.keys(baseline)) {
    if (!(name in current) && !owned.some(path => ownsPath(path, name))) outside.push(name);
  }
  return outside;
}

export function readyPackages(plan: WorkPackages, progress: ParallelProgress) {
  return plan.tasks.filter(task => {
    const item = progress.packages[task.id];
    if (!item || item.phase !== "pending") return false;
    return task.depends_on.every(id => progress.packages[id]?.phase === "completed");
  });
}

export function allPackagesComplete(plan: WorkPackages, progress: ParallelProgress) {
  return plan.tasks.every(task => progress.packages[task.id]?.phase === "completed");
}
