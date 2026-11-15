#!/usr/bin/env bun
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { workflowStatus } from "./workflow-status";

function orca(args: string[]) {
  const p = spawnSync(process.env.ORCA_ADE_BIN || "orca-ide", [...args, "--json"], { encoding: "utf8", timeout: 20_000 });
  if (p.error || p.status !== 0) throw new Error(p.error?.message || p.stderr.trim() || `Orca exit ${p.status}`);
  const data = JSON.parse(p.stdout);
  if (!data.ok) throw new Error(JSON.stringify(data.error));
  return data.result;
}

export function syncSidebar(runDir: string) {
  const configPath = resolve(runDir, "runner.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  if (!config.managed_parent || !config.managed_metadata_applied) return { skipped: "not a workflow-managed worktree" };
  const status = workflowStatus(runDir);
  const worktree = orca(["worktree", "show", "--worktree", `path:${config.worktree}`]).worktree;
  if (!worktree?.comment?.startsWith(`Orca workflow Run ${config.orca_run}`)) {
    throw new Error(`worktree ${config.worktree} is no longer labeled for Run ${config.orca_run}; inspect ownership`);
  }
  const desiredComment = `Orca workflow Run ${config.orca_run} · ${status.stage} · ${status.condition}`;
  const desiredBoard = status.stage === "complete" ? "completed" :
    ["waiting_for_user", "needs_inspection", "needs_resume", "unverifiable", "terminal_stage"].includes(String(status.condition))
      ? "in-review" : "in-progress";
  if (worktree.comment !== desiredComment || worktree.workspaceStatus !== desiredBoard) {
    orca(["worktree", "set", "--worktree", `path:${config.worktree}`, "--comment", desiredComment,
      "--workspace-status", desiredBoard]);
  }
  return { run: config.orca_run, worktree: config.worktree, stage: status.stage,
    condition: status.condition, comment: desiredComment, workspace_status: desiredBoard };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = (flag: string) => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };
  if (args[0] === "sync" && at("--run-dir")) {
    console.log(JSON.stringify(syncSidebar(at("--run-dir")!)));
  } else if (args[0] === "scan" && at("--root")) {
    const root = resolve(at("--root")!);
    const results = [];
    for (const name of readdirSync(root).sort()) {
      const dir = resolve(root, name);
      if (!existsSync(resolve(dir, "runner.json"))) continue;
      try { results.push(syncSidebar(dir)); }
      catch (error) { results.push({ run_dir: dir, error: String(error) }); }
    }
    console.log(JSON.stringify(results));
    if (results.some((item: any) => item.error)) process.exitCode = 1;
  } else {
    throw new Error("usage: workflow-sidebar.ts sync --run-dir DIR | scan --root ROOT");
  }
}
