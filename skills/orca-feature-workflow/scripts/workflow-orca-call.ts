// Shared subprocess handling for mailbox receipt and question routing. Writes are
// never retried here; the owning protocol retains their request/delivery identity.
import { spawnSync } from "node:child_process";

const TRANSIENT_CODES = new Set([
  "runtime_unavailable", "request_timeout", "timeout", "ETIMEDOUT", "ECONNRESET",
  "ECONNREFUSED", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN",
]);

export function callOrca(ade: string, args: string[], retryRead = false) {
  const timeout = 30_000;
  const waits = retryRead ? (process.env.ORCA_WORKFLOW_RETRY_WAITS_MS ?? "5000,20000,60000")
    .split(",").map(Number).filter(n => Number.isFinite(n) && n >= 0) : [];
  for (let attempt = 0; ; attempt++) {
    const call = spawnSync(ade, [...args, "--json"], { encoding: "utf8", timeout, maxBuffer: 8 * 1024 * 1024 });
    let response: any;
    try { response = JSON.parse(call.stdout); } catch { /* Preserve original output below. */ }
    if (!call.error && call.status === 0 && response?.ok) {
      if (attempt) console.log(JSON.stringify({ event: "orca_call_recovered", command: args.slice(0, 2).join(" "), attempts: attempt + 1 }));
      return response.result;
    }
    const processCode = (call.error as NodeJS.ErrnoException)?.code;
    // An explicit server refusal wins over any transport symptom. Unknown errors,
    // malformed receipts, executable failures and fencing are not transient.
    const transient = response?.error?.code ? TRANSIENT_CODES.has(response.error.code) :
      TRANSIENT_CODES.has(processCode ?? "") || !response && /\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN)\b/.test(call.stderr ?? "");
    const diagnostic = { command: args.slice(0, 2).join(" "), code: response?.error?.code ?? processCode ?? (call.signal ? "process_signalled" : "invalid_receipt"),
      request_id: response?.id, error: response?.error, process_error: call.error?.message,
      stdout: String(call.stdout ?? "").slice(0, 8000), stderr: String(call.stderr ?? "").slice(0, 8000),
      exit_code: call.status, signal: call.signal, process_code: processCode, timeout_ms: timeout, attempt: attempt + 1 };
    const retry = transient && attempt < waits.length;
    console.error(JSON.stringify({ event: retry ? "orca_call_retry" : "orca_call_failed", ...diagnostic,
      ...(retry ? { wait_ms: waits[attempt] } : {}) }));
    if (retry) { Bun.sleepSync(waits[attempt]); continue; }
    // A failed batch ack is safe to recover by receiving again: messages were
    // already fsynced, and persistMessage preserves their claim/resolution state.
    const recoverableRead = retryRead || args[1] === "check" && args.includes("--ack");
    throw Object.assign(new Error(`Orca ${diagnostic.command} failed: ${JSON.stringify(diagnostic)}`),
      { orca_code: diagnostic.code, orca_diagnostic: diagnostic, orca_unavailable: transient && recoverableRead });
  }
}
