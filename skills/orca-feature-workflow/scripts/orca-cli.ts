#!/usr/bin/env bun
// Retry only Orca's explicit pre-send prompt failure. A timeout after terminal.send may
// already have delivered input, so it must retain the original uncertain outcome.
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const native = process.env.ORCA_NATIVE_BIN || "orca-ide";
const confirmedNoInputMessage = "Orca could not verify prompt-delivery support, so no input was sent. Wait for the execution host to become reachable and retry.";
const promptSend = args[0] === "terminal" && args[1] === "send" && args.includes("--text") &&
  args.includes("--enter") && !args.includes("--interrupt") && args.includes("--json");
type NativeResult = { status: number; stdout: string; stderr: string; error?: Error; signal?: NodeJS.Signals };

function invokeNative(capture: boolean): Promise<NativeResult> {
  return new Promise(resolve => {
    const child = spawn(native, args, { detached: true, stdio: capture ? ["inherit", "pipe", "pipe"] : "inherit" });
    let stdout = "", stderr = "", error: Error | undefined;
    const terminate = (signal: NodeJS.Signals) => {
      // The caller may time out before native terminal.send returns. Kill the native
      // process group so no delayed send happens after the caller has given up.
      if (child.pid) {
        try { process.kill(-child.pid, signal); } catch { /* The child already exited. */ }
      }
      process.exit(signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143);
    };
    const signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];
    for (const signal of signals) process.on(signal, terminate);
    child.stdout?.on("data", chunk => { stdout += chunk; });
    child.stderr?.on("data", chunk => { stderr += chunk; });
    child.on("error", cause => { error = cause; });
    child.on("close", (code, signal) => {
      for (const name of signals) process.off(name, terminate);
      resolve({ status: code ?? 1, stdout, stderr, error, signal: signal ?? undefined });
    });
  });
}

if (!promptSend) {
  const result = await invokeNative(false);
  if (result.error) process.stderr.write(`${result.error.message}\n`);
  process.exit(result.status);
}
const delays = (process.env.ORCA_STATUS_SEND_RETRY_DELAYS_MS ?? "300,700,1500,3000,5000")
  .split(",").map(Number);
if (delays.length > 8 || delays.some(delay => !Number.isInteger(delay) || delay < 0 || delay > 10000)) {
  process.stderr.write("invalid ORCA_STATUS_SEND_RETRY_DELAYS_MS\n");
  process.exit(2);
}
for (let attempt = 0; ; attempt++) {
  const result = await invokeNative(true);
  let confirmedNoInput = false;
  if (!result.error && !result.signal) {
    try {
      const response = JSON.parse(result.stdout);
      confirmedNoInput = response?.ok === false && response.error?.code === "runtime_unavailable" &&
        response.error.message === confirmedNoInputMessage;
    } catch { /* Unknown response: do not retry a possible mutation. */ }
  }
  if (!confirmedNoInput || attempt >= delays.length) {
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      process.stdout.write(JSON.stringify({ ok: false, error: { code: "native_not_found", message: "Orca native CLI was not started, so no input was sent." } }) + "\n");
      process.exit(1);
    }
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.error) process.stderr.write(`${result.error.message}\n`);
    process.exit(result.status);
  }
  await Bun.sleep(delays[attempt]);
}
