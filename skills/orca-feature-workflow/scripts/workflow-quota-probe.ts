import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { outOfQuota, PROBE_STARTUP_CLEANUP_MS, quotaLimitIn, revalidateQuota, type Agent, type QuotaProbeResult } from "./workflow-quota";
import { stageAgent } from "./workflow-agents";

// Called only when a dispatch needs a provider. An available normal fallback
// stays available without spending a request on the blocked provider.
export function stageAgentWithRevalidation(workflow: any, runner: { worker_agent?: Agent } | undefined, stage: string,
  recheck: (agent: Agent, model?: string) => boolean = (agent, model) => recheckProvider(agent, agent, model)) {
  if (outOfQuota("claude") && outOfQuota("codex")) {
    const preferred = stageAgent(workflow, runner, stage).agent;
    for (const agent of [preferred, preferred === "claude" ? "codex" : "claude"] as Agent[]) {
      const choice = stageAgent(workflow, { worker_agent: agent }, stage);
      if (recheck(agent, choice.model)) break;
    }
  }
  return stageAgent(workflow, runner, stage, outOfQuota);
}

// This is an availability check, never a worker result or a review. The nonce
// proves that the successful response belongs to this particular request.
export function recheckProvider(agent: Agent, bin: string, model?: string, timeoutMs = 45_000): boolean {
  return revalidateQuota(agent, timeout => probeProviderNow(agent, bin, model, timeout), { timeoutMs });
}

// A terminal screen is only a hint. Probe the same provider and model before deciding that an
// in-flight worker really exhausted its quota; transport errors and malformed replies prove nothing.
export function probeProviderNow(agent: Agent, bin: string, model?: string, timeoutMs = 45_000): QuotaProbeResult {
    const dir = mkdtempSync(join(tmpdir(), "workflow-quota-probe-"));
    try {
      const nonce = randomUUID(), out = join(dir, "answer.json");
      const prompt = `Return exactly this JSON object: ${JSON.stringify({ available: true, nonce })}. Do not use tools or access files.`;
      const args = agent === "codex"
        ? ["exec", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "-C", dir, "--sandbox", "read-only", ...(model ? ["-m", model] : []), "-o", out, "-"]
        : ["-p", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", "", "--tools", "", "--restricted", ...(model ? ["--model", model] : [])];
      const supervisor = spawnSync(process.execPath, [import.meta.filename, "--probe-process"], {
        cwd: dir, detached: true, input: JSON.stringify({ bin, args, dir, prompt, timeout: timeoutMs }), encoding: "utf8", timeout: timeoutMs + PROBE_STARTUP_CLEANUP_MS, killSignal: "SIGKILL", maxBuffer: 2 * 1024 * 1024,
      });
      // The provider inherits the supervisor's new process group. Even if the
      // supervisor is suspended and cannot run its timer, the caller can stop
      // that exact child group after its own hard timeout.
      if (Number.isInteger(supervisor.pid) && supervisor.pid > 0) { try { process.kill(-supervisor.pid, "SIGKILL"); } catch { /* group already ended */ } }
      let result: { status: number | null; stdout: string; stderr: string; error?: string };
      try { result = supervisor.status === 0 ? JSON.parse(supervisor.stdout) : { status: null, stdout: "", stderr: supervisor.stderr, error: supervisor.error?.message ?? "probe supervisor failed" }; }
      catch { result = { status: null, stdout: "", stderr: "", error: "probe supervisor returned malformed output" }; }
      let text = String(result.stdout ?? ""), failed = result.status !== 0 || !!result.error;
      if (agent === "claude") {
        try { const envelope = JSON.parse(text); failed ||= envelope.is_error === true; text = String(envelope.result ?? ""); } catch { failed = true; }
      } else if (!failed) {
        if (!existsSync(out)) failed = true;
        else text = readFileSync(out, "utf8");
      }
      if (failed) return { available: false, limit: quotaLimitIn(`${text}\n${result.stderr ?? ""}`) };
      try {
        // A sentence before the object does not make the provider unavailable.
        const answer = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
        return { available: answer.available === true && answer.nonce === nonce };
      } catch { return { available: false }; }
    } finally { rmSync(dir, { recursive: true, force: true }); }
}

// Keep the caller synchronous while a separate bounded supervisor owns the
// provider's POSIX process group. Killing only a CLI launcher leaves its native
// child running; this supervisor terminates the entire group on timeout.
if (import.meta.main && process.argv[2] === "--probe-process") {
  const request = JSON.parse(await Bun.stdin.text());
  const result = await new Promise<{ status: number | null; stdout: string; stderr: string; error?: string }>(resolve => {
    const child = spawn(request.bin, request.args, { cwd: request.dir, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "", error: string | undefined, bytes = 0;
    const stop = () => { try { process.kill(-process.pid, "SIGKILL"); } catch { /* group already ended */ } };
    const timer = setTimeout(() => { error = "provider probe timed out"; stop(); }, request.timeout);
    const interrupted = () => { stop(); process.exit(1); };
    process.once("SIGTERM", interrupted); process.once("SIGINT", interrupted); process.once("SIGHUP", interrupted);
    const collect = (target: "stdout" | "stderr", data: Buffer) => {
      bytes += data.length;
      if (bytes > 1024 * 1024) { error = "provider probe output exceeded limit"; stop(); return; }
      if (target === "stdout") stdout += data.toString(); else stderr += data.toString();
    };
    child.stdout!.on("data", data => collect("stdout", data)); child.stderr!.on("data", data => collect("stderr", data));
    child.stdin!.on("error", () => {});
    child.on("error", failure => { error = failure.message; });
    child.on("close", status => {
      clearTimeout(timer);
      process.removeListener("SIGTERM", interrupted); process.removeListener("SIGINT", interrupted); process.removeListener("SIGHUP", interrupted);
      resolve({ status, stdout, stderr, ...(error ? { error } : {}) });
    });
    child.stdin!.end(request.prompt);
  });
  console.log(JSON.stringify(result));
}
