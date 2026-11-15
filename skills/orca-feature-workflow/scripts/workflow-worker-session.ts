// A retained session is reusable only when its original launch replaced the shell.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

type Context = { run: string; worktree: string; terminal: string; agent?: string };
export type WorkerLaunch = { kind: "exec"; agent: string; terminal: string; worktree_path: string;
  process_incarnation: string; ready: { satisfied: true; status: "running" } };
const incarnation = (terminal: any) => typeof terminal?.ptyId === "string" && terminal.ptyId &&
  typeof terminal?.incarnationId === "string" && terminal.incarnationId ? `${terminal.ptyId}:${terminal.incarnationId}` : undefined;

export function makeWorkerLaunch(context: Context, terminal: any): WorkerLaunch {
  const identity = incarnation(terminal);
  if (!identity || terminal.handle !== context.terminal || terminal.connected !== true || terminal.writable !== true ||
      typeof terminal.worktreePath !== "string" || !terminal.worktreePath || terminal.agentIdentity !== context.agent ||
      context.worktree.startsWith("path:") && resolve(context.worktree.slice(5)) !== resolve(terminal.worktreePath))
    throw new Error("new exec worker did not confirm its exact terminal identity");
  return { kind: "exec", agent: context.agent!, terminal: context.terminal, worktree_path: terminal.worktreePath,
    process_incarnation: identity, ready: { satisfied: true, status: "running" } };
}

export function readWorkerLaunch(receiptPath: string, context: Context): WorkerLaunch {
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  const launch = receipt.worker_launch;
  if (receipt.run !== context.run || receipt.worktree !== context.worktree || receipt.terminal !== context.terminal ||
      receipt.turn_started !== true || typeof receipt.task !== "string" || !receipt.task ||
      launch?.kind !== "exec" || launch.terminal !== context.terminal || typeof launch.agent !== "string" ||
      context.agent && launch.agent !== context.agent || typeof launch.worktree_path !== "string" || !launch.worktree_path ||
      context.worktree.startsWith("path:") && resolve(context.worktree.slice(5)) !== resolve(launch.worktree_path) ||
      typeof launch.process_incarnation !== "string" || !launch.process_incarnation ||
      launch.ready?.satisfied !== true || launch.ready.status !== "running")
    throw new Error("author receipt does not prove an exec launch for this Run and terminal");
  return launch as WorkerLaunch;
}

export function checkWorkerSession(launch: WorkerLaunch, terminal: any): void {
  if (terminal?.handle !== launch.terminal || terminal.connected !== true || terminal.writable !== true ||
      terminal.worktreePath !== launch.worktree_path || terminal.agentIdentity !== launch.agent ||
      incarnation(terminal) !== launch.process_incarnation)
    throw new Error("retained author instance changed or cannot be confirmed; no task text may be sent");
}
