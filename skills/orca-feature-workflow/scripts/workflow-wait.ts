#!/usr/bin/env bun
// Bounded observation only: this never launches, resumes, retries or cancels a product operation.
// Probe/diagnose adapters must make read-only queries for the exact operationId.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";

export type WaitSpec = {
  operationId: string; probe: string[]; diagnose?: string[];
  timeoutMs: number; idleMs: number; intervalMs: number; probeTimeoutMs: number;
};
type Observation = {
  operationId: string; state: "running" | "awaiting_authorization" | "completed" | "failed" | "cancelled" | "unknown";
  progress?: string; authorization: unknown;
  action: { state: "unknown" | "pending" | "succeeded" | "failed"; receipt?: string };
  evidence: string[];
};
type Outcome = "completed" | "failed" | "cancelled" | "timeout" | "stalled" | "probe_error";
export type WaitResult = {
  operationId: string; outcome: Outcome; trigger: Outcome; startedAt: number; checkedAt: number;
  deadline: number; lastProgressAt: number; observation?: Observation; error?: string; diagnosticError?: string;
  diagnosis: { missing: string[]; next: string; actionReceiptPresent: boolean };
};
type Dependencies = {
  now: () => number; sleep: (ms: number) => Promise<void>;
  probe: (argv: string[], budgetMs: number, kind: string) => Promise<unknown>;
  update?: (snapshot: unknown) => void;
};
function validate(spec: WaitSpec) {
  if (typeof spec.operationId !== "string" || !spec.operationId.trim()) throw new Error("operationId is required");
  for (const key of ["probe", ...(spec.diagnose === undefined ? [] : ["diagnose"])] as const) {
    const argv = spec[key as "probe" | "diagnose"];
    if (!Array.isArray(argv) || !argv.length || argv.some(x => typeof x !== "string" || !x || x.includes("\0"))) throw new Error(`${key} must be an argv array`);
  }
  for (const key of ["timeoutMs", "idleMs", "intervalMs", "probeTimeoutMs"] as const)
    if (!Number.isFinite(spec[key]) || spec[key] <= 0) throw new Error(`${key} must be finite and positive`);
  if (spec.intervalMs > 60_000 || spec.probeTimeoutMs > 60_000) throw new Error("each observation and poll interval must be at most 60000 ms");
}
function observation(value: any, id: string): Observation {
  if (!value || value.operationId !== id) throw new Error("probe operationId does not match this wait");
  if (!["running", "awaiting_authorization", "completed", "failed", "cancelled", "unknown"].includes(value.state)) throw new Error("probe has no recognized structured state");
  if (value.progress !== undefined && typeof value.progress !== "string") throw new Error("progress must identify an actual step, not a heartbeat");
  const action = value.action ?? { state: "unknown" };
  if (!["unknown", "pending", "succeeded", "failed"].includes(action.state)) throw new Error("invalid action state");
  const receipt = typeof action.receipt === "string" && action.receipt.trim() ? action.receipt : undefined;
  return { operationId: id, state: value.state, ...(value.progress !== undefined ? { progress: value.progress } : {}),
    authorization: value.authorization ?? null,
    action: { state: action.state === "succeeded" && !receipt ? "unknown" : action.state, ...(receipt ? { receipt } : {}) },
    evidence: Array.isArray(value.evidence) ? value.evidence.filter((x: unknown) => typeof x === "string") : [] };
}
function terminal(state?: string): Outcome | undefined {
  return state === "completed" || state === "failed" || state === "cancelled" ? state : undefined;
}
async function command(argv: string[], timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const group = process.platform !== "win32";
    const child = spawn(argv[0], argv.slice(1), { detached: group, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", finished = false;
    const kill = () => { try { if (group && child.pid) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch {} };
    const finish = (error?: Error, value?: unknown) => {
      if (finished) return; finished = true; clearTimeout(timer);
      process.removeListener("SIGTERM", terminated); process.removeListener("SIGINT", interrupted);
      if (error) { kill(); reject(error); } else resolve(value);
    };
    const terminated = () => { kill(); process.exit(143); }, interrupted = () => { kill(); process.exit(130); };
    process.once("SIGTERM", terminated); process.once("SIGINT", interrupted);
    const timer = setTimeout(() => finish(new Error("probe timeout: inspect the exact operation, authorization and action receipts")), timeoutMs);
    child.stdout.on("data", chunk => { stdout += chunk; if (stdout.length > 256 * 1024) finish(new Error("probe output exceeded 256 KiB")); });
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-1000); });
    child.on("error", error => finish(error));
    child.on("close", code => {
      if (finished) return;
      if (code !== 0) { finish(new Error(`probe exited ${code}: ${stderr}`)); return; }
      try { finish(undefined, JSON.parse(stdout)); } catch { finish(new Error("probe did not return one JSON observation")); }
    });
  });
}

export async function waitForOperation(spec: WaitSpec, overrides: Partial<Dependencies> = {}): Promise<WaitResult> {
  validate(spec);
  const deps: Dependencies = { now: Date.now, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), probe: command, ...overrides };
  const startedAt = deps.now(), deadline = startedAt + spec.timeoutMs;
  let lastProgressAt = startedAt, last: Observation | undefined, token: string | undefined;
  const finish = async (trigger: Outcome, error?: string): Promise<WaitResult> => {
    let diagnosticError: string | undefined;
    // A separate read-only diagnosis can discover a completion that the normal waiter missed.
    // Its own bounded budget is additional to the observation deadline; it never retries an action.
    if (!terminal(last?.state) && spec.diagnose) {
      try { last = observation(await deps.probe(spec.diagnose, spec.probeTimeoutMs, "diagnosis"), spec.operationId); }
      catch (e) { diagnosticError = String(e); }
    }
    const outcome = terminal(last?.state) ?? trigger;
    const missing: string[] = [];
    if (!last) missing.push("operation state");
    if (last?.authorization === null || !last) missing.push("authorization/resumption state (if applicable)");
    if (!last?.action.receipt) missing.push("action receipt");
    if (last?.action.state !== "succeeded" || !last.action.receipt) missing.push("independent business outcome verification");
    const result: WaitResult = { operationId: spec.operationId, outcome, trigger, startedAt, checkedAt: deps.now(), deadline, lastProgressAt,
      ...(last ? { observation: last } : {}), ...(error ? { error } : {}), ...(diagnosticError ? { diagnosticError } : {}),
      diagnosis: { missing, actionReceiptPresent: Boolean(last?.action.receipt),
        next: outcome === "completed" ? "Observer completed; separately verify the required business action. Never resend an action with an unknown result."
          : "Give the coordinator this diagnosis: inspect the original operation, authorization/resumption and action records; retain the same Task/Dispatch and do not restart or resend it." } };
    deps.update?.(result);
    return result;
  };
  for (;;) {
    const now = deps.now();
    if (now >= deadline) return finish("timeout");
    if (now - lastProgressAt >= spec.idleMs) return finish("stalled");
    const budget = Math.min(spec.probeTimeoutMs, deadline - now, spec.idleMs - (now - lastProgressAt));
    try { last = observation(await deps.probe(spec.probe, budget, "probe"), spec.operationId); }
    catch (e) {
      return finish(deps.now() >= deadline ? "timeout" : deps.now() - lastProgressAt >= spec.idleMs ? "stalled" : "probe_error", String(e));
    }
    const done = terminal(last.state);
    if (done) return finish(done);
    // Sampling times, log labels and heartbeat counters deliberately cannot reset this clock.
    const auth = last.authorization && typeof last.authorization === "object" ? last.authorization as Record<string, unknown> : {};
    const next = JSON.stringify([last.state, last.progress ?? null, auth.state ?? null, auth.requestId ?? null, auth.resumedOperationId ?? null, last.action]);
    if (token === undefined || next !== token) { token = next; lastProgressAt = deps.now(); }
    deps.update?.({ operationId: spec.operationId, outcome: "observing", startedAt, checkedAt: deps.now(), deadline, lastProgressAt, observation: last });
    await deps.sleep(Math.max(0, Math.min(spec.intervalMs, deadline - deps.now(), spec.idleMs - (deps.now() - lastProgressAt))));
  }
}
if (import.meta.main) {
  const args = process.argv.slice(2), arg = (name: string) => { const n = args.indexOf(name); return n < 0 ? undefined : args[n + 1]; };
  const specPath = arg("--spec"), output = arg("--output");
  try {
    if (!specPath || !output) throw new Error("usage: workflow-wait.ts --spec JSON --output RESULT (run long waits in a managed background session)");
    const spec = JSON.parse(readFileSync(specPath, "utf8"));
    const result = await waitForOperation(spec, { update: snapshot => {
      const temp = `${output}.${randomUUID()}.tmp`;
      writeFileSync(temp, JSON.stringify(snapshot, null, 2) + "\n", { mode: 0o600 }); renameSync(temp, output);
    } });
    console.log(JSON.stringify(result));
    process.exitCode = result.outcome === "completed" ? 0 : ["failed", "cancelled"].includes(result.outcome) ? 1 : result.outcome === "probe_error" ? 3 : 2;
  } catch (e) { console.error(String(e)); process.exitCode = 3; }
}
