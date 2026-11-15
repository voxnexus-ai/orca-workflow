import { test, expect } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const cli = resolve(import.meta.dir, "../scripts/orca-cli.ts");

function attempt(mode: "safe_once" | "safe_always" | "ambiguous" | "misleading", command = ["terminal", "send", "--terminal", "term_worker", "--text", "exact prompt", "--enter", "--json"]) {
  const dir = mkdtempSync(join(tmpdir(), "orca-cli-preflight-"));
  const native = join(dir, "native-orca"), calls = join(dir, "calls.jsonl");
  writeFileSync(native, `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const path = process.env.TEST_CALLS!;
const prior = existsSync(path) ? readFileSync(path, "utf8").trim().split("\\n").filter(Boolean).length : 0;
appendFileSync(path, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.env.TEST_MODE === "safe_always" || prior === 0) {
  const message = process.env.TEST_MODE === "ambiguous" ? "request timed out after dispatch" : process.env.TEST_MODE === "misleading" ? "An earlier prompt may have been sent; this attempt says no input was sent." : "Orca could not verify prompt-delivery support, so no input was sent. Wait for the execution host to become reachable and retry.";
  process.stdout.write(JSON.stringify({ok:false,error:{code:"runtime_unavailable",message}}));
  process.exit(1);
}
process.stdout.write(JSON.stringify({ok:true,result:{send:{accepted:true,prompt:{requestId:"request_one",stages:["turn_started"]}}}}));
`);
  chmodSync(native, 0o755);
  const result = Bun.spawnSync([process.execPath, cli, ...command], {
    stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_NATIVE_BIN: native,
      ORCA_STATUS_SEND_RETRY_DELAYS_MS: "0,0", TEST_MODE: mode, TEST_CALLS: calls },
  });
  return { result, calls: readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]) };
}

test("a confirmed pre-send failure retries the identical prompt and receives one result", () => {
  const { result, calls } = attempt("safe_once");
  expect(result.exitCode).toBe(0);
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual(calls[0]);
  expect(JSON.parse(result.stdout.toString()).result.send.prompt.requestId).toBe("request_one");
});

test("an ambiguous terminal failure is never retried", () => {
  const { result, calls } = attempt("ambiguous");
  expect(result.exitCode).toBe(1);
  expect(calls).toHaveLength(1);
});

test("a weaker no-input phrase does not authorize replay", () => {
  const { result, calls } = attempt("misleading");
  expect(result.exitCode).toBe(1);
  expect(calls).toHaveLength(1);
});

test("repeated confirmed no-input responses stop after the bounded retry budget", () => {
  const { result, calls } = attempt("safe_always");
  expect(result.exitCode).toBe(1);
  expect(calls).toHaveLength(3);
});

test("a command that is not an agent prompt is never retried", () => {
  const { result, calls } = attempt("safe_once", ["terminal", "show", "--terminal", "term_worker", "--json"]);
  expect(result.exitCode).toBe(1);
  expect(calls).toHaveLength(1);
});

test("a missing native CLI reports a structured no-input result", () => {
  const missing = join(mkdtempSync(join(tmpdir(), "orca-cli-missing-")), "not-installed");
  const result = Bun.spawnSync([process.execPath, cli, "terminal", "send", "--terminal", "term_worker", "--text", "exact prompt", "--enter", "--json"],
    { env: { ...process.env, ORCA_NATIVE_BIN: missing } });
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ ok: false, error: { code: "native_not_found", message: "Orca native CLI was not started, so no input was sent." } });
});

test("stopping the wrapper also stops the native CLI before a delayed send", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-cli-cancel-"));
  const native = join(dir, "native-orca"), marker = join(dir, "late-send"), started = join(dir, "started");
  writeFileSync(native, `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
writeFileSync(process.env.TEST_STARTED!, "started");
setTimeout(() => { writeFileSync(process.env.TEST_MARKER!, "sent"); process.stdout.write('{"ok":true}'); }, 5000);
`);
  chmodSync(native, 0o755);
  const child = spawn(process.execPath, [cli, "terminal", "send", "--terminal", "term_worker", "--text", "exact prompt", "--enter", "--json"], {
    env: { ...process.env, ORCA_NATIVE_BIN: native, TEST_MARKER: marker, TEST_STARTED: started }, stdio: "ignore",
  });
  try {
    const deadline = Date.now() + 180_000;
    // The native CLI creates the file before writing it: wait for its content, not just its name.
    while (!(existsSync(started) && readFileSync(started, "utf8") === "started") && Date.now() < deadline) await Bun.sleep(10);
    expect(readFileSync(started, "utf8")).toBe("started");
    const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    await exited;
  } finally { if (child.exitCode === null) child.kill("SIGKILL"); }
  // The send is delayed far beyond how long a busy machine takes to deliver the stop, and checked only after it would have happened.
  await Bun.sleep(5500);
  expect(() => readFileSync(marker)).toThrow();
});
