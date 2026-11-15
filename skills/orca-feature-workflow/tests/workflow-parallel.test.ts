import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { allPackagesComplete, changesOutsidePackages, dirtyFingerprints, readyPackages, prepareGradleWrappers, type ParallelProgress } from "../scripts/workflow-parallel";
import type { WorkPackages } from "../scripts/workflow-work-packages";

const plan: WorkPackages = { version: 1, integration_owner: "coordinator", tasks: [
  { id: "TASK-01", description: "API", depends_on: [], owned_paths: ["api.py"], validation: ["test API"] },
  { id: "TASK-02", description: "UI", depends_on: [], owned_paths: ["ui.py"], validation: ["test UI"] },
  { id: "TASK-03", description: "integration", depends_on: ["TASK-01", "TASK-02"], owned_paths: ["integration.py"], validation: ["test integration"] },
] };

test("Gradle setup precedes the baseline and repeated setup does not trip ownership checks", () => {
  const repo = mkdtempSync(join(tmpdir(), "workflow-gradle-baseline-"));
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", repo, ...args]);
    expect(result.status, result.stderr.toString()).toBe(0);
  };
  try {
    git("init", "-q"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.test");
    writeFileSync(join(repo, "gradlew"), "#!/bin/sh\n# gradle-wrapper.jar\nexit 0\n");
    git("add", "gradlew"); git("commit", "-qm", "base");
    // A stand-in for a local Gradle build controller: it patches the wrapper once and hides the patch from Git.
    const controller = join(repo, "..", `${repo.split("/").pop()}-controller.py`);
    writeFileSync(controller, [
      "import subprocess, sys",
      "repo = sys.argv[-1]; path = repo + '/gradlew'",
      "text = open(path).read()",
      "if 'GRADLE BUILD CONTROL' not in text: open(path, 'w').write(text + '# GRADLE BUILD CONTROL\\n')",
      "subprocess.run(['git', '-C', repo, 'update-index', '--skip-worktree', 'gradlew'], check=True)",
    ].join("\n") + "\n");
    mkdirSync(join(repo, "tools"));
    writeFileSync(join(repo, "tools/gradlew"), "#!/bin/sh\necho custom\n");
    prepareGradleWrappers(repo, controller);
    expect(readFileSync(join(repo, "gradlew"), "utf8")).toContain("GRADLE BUILD CONTROL");
    const baseline = dirtyFingerprints(repo);
    prepareGradleWrappers(repo, controller);
    expect(dirtyFingerprints(repo)).toEqual(baseline);
    expect(changesOutsidePackages(plan, baseline, repo)).toEqual([]);
    // Git leaves the patched wrapper alone, so it is never committed.
    expect(spawnSync("git", ["-C", repo, "status", "--porcelain", "--", "gradlew"]).stdout.toString()).toBe("");
  } finally { rmSync(repo, { recursive: true, force: true }); rmSync(join(repo, "..", `${repo.split("/").pop()}-controller.py`), { force: true }); }
});

test("dependency scheduler releases independent packages together and waits for both", () => {
  const progress: ParallelProgress = { plan_sha256: "plan", baseline_dirty: {}, packages: {
    "TASK-01": { id: "TASK-01", phase: "pending", handoff: "", task_file: "" },
    "TASK-02": { id: "TASK-02", phase: "pending", handoff: "", task_file: "" },
    "TASK-03": { id: "TASK-03", phase: "pending", handoff: "", task_file: "" },
  } };
  expect(readyPackages(plan, progress).map(task => task.id)).toEqual(["TASK-01", "TASK-02"]);
  progress.packages["TASK-01"].phase = "completed";
  expect(readyPackages(plan, progress).map(task => task.id)).toEqual(["TASK-02"]);
  progress.packages["TASK-02"].phase = "completed";
  expect(readyPackages(plan, progress).map(task => task.id)).toEqual(["TASK-03"]);
  progress.packages["TASK-03"].phase = "completed";
  expect(allPackagesComplete(plan, progress)).toBe(true);
});

test("changes outside package ownership are reported, preexisting dirty files are not", () => {
  const repo = mkdtempSync(join(tmpdir(), "workflow-parallel-owned-"));
  const git = (...args: string[]) => { const p = spawnSync("git", ["-C", repo, ...args]); expect(p.status, p.stderr.toString()).toBe(0); };
  git("init", "-q"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.test");
  writeFileSync(join(repo, "api.py"), "original\n");
  writeFileSync(join(repo, "notes.md"), "original\n");
  git("add", "api.py", "notes.md"); git("commit", "-qm", "base");
  writeFileSync(join(repo, "notes.md"), "preexisting note\n");
  const baseline = dirtyFingerprints(repo);
  writeFileSync(join(repo, "api.py"), "owned change\n");
  expect(changesOutsidePackages(plan, baseline, repo)).toEqual([]);
  writeFileSync(join(repo, "notes.md"), "worker changed note\n");
  expect(changesOutsidePackages(plan, baseline, repo)).toEqual(["notes.md"]);
});
