// A coordinator can be a PTY terminal or an Orca chat session. Never substitute
// a focused terminal for a session: that would consume another agent's mailbox.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

type Binding = { coordinator: string; orca_run: string };
type OrcaCall = (...args: string[]) => any;
export const isChatCoordinator = (address: string) => address.startsWith("orca_session_id:");

export function currentChatCoordinator(call: OrcaCall): string {
  const caller = call("status").caller;
  if (!caller?.live || typeof caller.orcaSessionId !== "string" || !isChatCoordinator(caller.orcaSessionId))
    throw new Error("no live coordinator session; terminal coordinators must provide --coordinator with their own handle");
  return caller.orcaSessionId;
}

export function verifyCoordinatorWorktree(coordinator: string, worktree: string, call: OrcaCall) {
  if (!isChatCoordinator(coordinator)) {
    const terminal = call("terminal", "show", "--terminal", coordinator).terminal;
    if (resolve(terminal.worktreePath) !== resolve(worktree))
      throw new Error(`coordinator ${coordinator} belongs to ${terminal.worktreePath}, expected ${worktree}`);
    return;
  }
  if (currentChatCoordinator(call) !== coordinator) throw new Error("coordinator differs from this live Orca session");
  // The host inventory ties the live chat to its workspace; cwd by itself is not
  // ownership evidence. A missing/truncated inventory must fail closed.
  const id = coordinator.slice("orca_session_id:".length);
  const worktrees = call("worktree", "ps", "--limit", "100").worktrees ?? [];
  const owners = worktrees.filter((item: any) => item.agents?.some((agent: any) =>
    agent.structuredHostOwned === true && typeof agent.paneKey === "string" &&
    agent.paneKey.startsWith(`structured-agent-session-${id}:`)));
  if (owners.length !== 1 || resolve(owners[0].path) !== resolve(worktree))
    throw new Error(`coordinator session worktree cannot be verified as ${worktree}`);
}

export function coordinatorSendArgs(config: Binding, text: string, requestId?: string, waitSeconds = "5"): string[] {
  if (isChatCoordinator(config.coordinator)) return ["orchestration", "send", "--from", config.coordinator,
    "--to", config.coordinator, "--run", config.orca_run, "--type", "status", "--subject", "Workflow coordinator notification",
    "--body", text, "--payload", JSON.stringify({ workflow_coordinator_wake: true }), "--retry-request", requestId ?? randomUUID()];
  return ["terminal", "send", "--terminal", config.coordinator, "--text", text, "--enter", "--wait-submit", waitSeconds,
    ...(requestId ? ["--retry-request", requestId] : [])];
}

export function coordinatorSendReceipt(coordinator: string, result: any, requestId?: string): { requestId?: string; stages: string[] } {
  if (isChatCoordinator(coordinator)) return { requestId,
    stages: result?.message?.id ? ["input_accepted"] : [] }; // Mail enqueue is never proof of a started turn or receipt.
  return { requestId: result?.send?.prompt?.requestId, stages: result?.send?.prompt?.stages ?? [] };
}

export function isCoordinatorWake(message: any, config: Binding): boolean {
  if (!isChatCoordinator(config.coordinator) || message?.type !== "status" ||
      message.from_handle !== config.coordinator || message.run_id !== config.orca_run) return false;
  try {
    const payload = typeof message.payload === "string" ? JSON.parse(message.payload) : message.payload;
    return payload?.workflow_coordinator_wake === true;
  } catch { return false; }
}

// Chat Runs deliberately expose coordinator_handle=null. run-current authenticates
// the session's bound Run on the host instead of guessing from that nullable field.
export function verifyCoordinatorRun(coordinator: string, runId: string, call: OrcaCall): string {
  if (isChatCoordinator(coordinator)) {
    if (currentChatCoordinator(call) !== coordinator) throw new Error("coordinator differs from this live Orca session");
    const current = call("orchestration", "run-current", "--from", coordinator).run;
    if (current?.id !== runId) throw new Error(`coordinator session is not bound to Run ${runId}`);
    return coordinator;
  }
  const bound = call("orchestration", "run-show", "--id", runId).run?.coordinator_handle;
  if (bound !== coordinator) throw new Error(`Orca Run ${runId} coordinator is ${bound ?? "unknown"}, expected ${coordinator}; run orca orchestration run-use --id ${runId} --from ${coordinator} first`);
  return coordinator;
}

export function coordinatorOwnsTask(task: any, dispatch: any, coordinator: string): boolean {
  if (!task || !dispatch || dispatch.task_id !== task.id || dispatch.run_id !== task.run_id) return false;
  return coordinatorOwnsDispatch(dispatch, coordinator) && (isChatCoordinator(coordinator)
    ? task.created_by_terminal_handle == null : task.created_by_terminal_handle === coordinator);
}

export function coordinatorOwnsDispatch(dispatch: any, coordinator: string): boolean {
  if (!dispatch) return false;
  return isChatCoordinator(coordinator) ? dispatch.creator_handle == null &&
    dispatch.creator_orca_session_id === coordinator.slice("orca_session_id:".length) : dispatch.creator_handle === coordinator;
}

// The shared watcher is launched by one coordinator but serves many local Runs.
// A chat's detached helper must carry that Run's saved session lineage, rather
// than a sibling caller inherited from whichever Run started the watcher first.
// Orca remains responsible for validating session liveness and host authority.
export function coordinatorSendEnvironment(coordinator: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!isChatCoordinator(coordinator)) return env;
  return { ...env, ORCA_AGENT_SESSION_ID: coordinator.slice("orca_session_id:".length),
    ORCA_TERMINAL_HANDLE: undefined, ORCA_PANE_KEY: undefined };
}
