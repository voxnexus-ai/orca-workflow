import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { judge } from "../scripts/workflow-judge";
import { markOutOfQuota, outOfQuota, probeQuotaHint, revalidateQuota } from "../scripts/workflow-quota";
import { recheckProvider, stageAgentWithRevalidation } from "../scripts/workflow-quota-probe";

function withOldMark(body: (file: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "quota-claims-")), file = join(dir, "quota.json");
  const before = process.env.ORCA_WORKFLOW_QUOTA_FILE;
  process.env.ORCA_WORKFLOW_QUOTA_FILE = file;
  const at = new Date(Date.now() - 3_600_000).toISOString(), until = new Date(Date.now() + 86_400_000).toISOString();
  writeFileSync(file, JSON.stringify({ codex: { at, until, reason: "old" }, claude: { at, until, reason: "other" } }));
  try { body(file); } finally { if (before === undefined) delete process.env.ORCA_WORKFLOW_QUOTA_FILE; else process.env.ORCA_WORKFLOW_QUOTA_FILE = before; }
}

test("quoted quota hints share a provider/model probe lease and cool down successful checks", () => withOldMark(() => {
  let time = Date.now(), calls = 0;
  const options = { now: () => time, cooldownMs: 100, leaseMs: 50 };
  expect(probeQuotaHint("codex", "gpt-6.1-sol", "term_a", () => {
    calls++;
    expect(probeQuotaHint("codex", "gpt-6.1-sol", "term_b", () => { calls++; return { available: true }; }, options)).toBeUndefined();
    return { available: true };
  }, options)).toEqual({ available: true });
  expect(probeQuotaHint("codex", "gpt-6.1-sol", "term_a", () => { calls++; return { available: true }; }, options)).toBeUndefined();
  expect(calls).toBe(1);
  expect(probeQuotaHint("codex", "gpt-6.1-sol", "term_b", () => { calls++; return { available: false,
    limit: { until: new Date(time + 3_600_000), line: "real limit" } }; }, options)?.limit?.line).toBe("real limit");
  expect(calls).toBe(2);
  time += 101;
  expect(probeQuotaHint("codex", "gpt-6.1-sol", "term_a", () => { calls++; return { available: true }; }, options)).toEqual({ available: true });
  expect(calls).toBe(3);
}));

test("a confirmed quota result survives a failed lease cleanup", () => withOldMark(file => {
  const lock = `${file}.lock`;
  try {
    const result = probeQuotaHint("codex", "gpt-6.1-sol", "term_a", () => {
      mkdirSync(lock);
      writeFileSync(join(lock, "owner-live.json"), JSON.stringify({ pid: process.pid, host: hostname(), token: "live" }));
      return { available: false, limit: { until: new Date(Date.now() + 3_600_000), line: "actual limit" } };
    });
    expect(result?.limit?.line).toBe("actual limit");
  } finally { rmSync(lock, { recursive: true, force: true }); }
}));

test("an overlapping caller cannot duplicate the probe or clear a newer genuine limit", () => withOldMark(file => {
  let nestedCalls = 0;
  expect(revalidateQuota("codex", () => {
    expect(revalidateQuota("codex", () => { nestedCalls++; return { available: true }; })).toBe(false);
    markOutOfQuota("codex", "new real limit", new Date(Date.now() + 2 * 86_400_000));
    return { available: true };
  })).toBe(false);
  expect(nestedCalls).toBe(0);
  expect(JSON.parse(readFileSync(file, "utf8")).codex.reason).toBe("new real limit");
  expect(outOfQuota("claude")).toBe(true);
}));

test("failed probes retain the mark and impose a cooldown without blocking after expiry", () => withOldMark(() => {
  let time = Date.now(), calls = 0;
  const probe = () => { calls++; throw new Error("network unavailable"); };
  const options = { now: () => time, cooldownMs: 100, timeoutMs: 10 };
  expect(revalidateQuota("codex", probe, options)).toBe(false);
  expect(revalidateQuota("codex", probe, options)).toBe(false);
  expect(calls).toBe(1);
  time += 101;
  expect(revalidateQuota("codex", () => { calls++; return { available: true }; }, options)).toBe(true);
  expect(calls).toBe(2);
  expect(outOfQuota("claude")).toBe(true);
}));

test("a response after its lease expires cannot clear the cached limit", () => withOldMark(() => {
  let time = Date.now();
  expect(revalidateQuota("codex", () => {
    time += 16_000;
    return { available: true };
  }, { now: () => time, timeoutMs: 10 })).toBe(false);
  expect(outOfQuota("codex")).toBe(true);
}));

test("dispatch selection rechecks the configured model and normal fallback launches no probe", () => withOldMark(() => {
  const workflow = { defaults: { agent_fallback_models: { codex: "gpt-6.1-sol", claude: "opus" } }, agents: {
    PM: { provider: "claude", model: "fable", stages: ["spec"] },
    RD: { provider: "codex", model: "gpt-6.1-sol", stages: ["implement"] },
  } };
  const seen: unknown[] = [];
  const choice = stageAgentWithRevalidation(workflow, undefined, "implement", (agent, model) => {
    seen.push({ agent, model });
    return revalidateQuota(agent, () => ({ available: true }));
  });
  expect(choice).toEqual({ agent: "codex", model: "gpt-6.1-sol" });
  expect(seen).toEqual([{ agent: "codex", model: "gpt-6.1-sol" }]);
  expect(stageAgentWithRevalidation(workflow, undefined, "spec", () => { throw new Error("unused probe"); })).toEqual({ agent: "codex", model: "gpt-6.1-sol", fallback: true });
}));

test("fresh genuine limits and another provider's records survive a failed recheck", () => withOldMark(file => {
  markOutOfQuota("codex", "just reached", new Date(Date.now() + 86_400_000));
  expect(revalidateQuota("codex", () => { throw new Error("must not probe fresh limit"); })).toBe(false);
  const stored = JSON.parse(readFileSync(file, "utf8"));
  expect(stored.codex.reason).toBe("just reached");
  expect(stored.claude.reason).toBe("other");
  expect(stored.probes).toBeUndefined();
}));

test("a living lock owner is not displaced just because its lock is old", () => withOldMark(file => {
  const lock = `${file}.lock`, owner = JSON.stringify({ pid: process.pid, host: hostname(), token: "living-owner" });
  writeFileSync(lock, owner);
  const old = new Date(Date.now() - 60_000); utimesSync(lock, old, old);
  const before = readFileSync(file, "utf8");
  expect(() => markOutOfQuota("codex", "must not write", new Date(Date.now() + 86_400_000))).toThrow("quota lock unavailable");
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(readFileSync(lock, "utf8")).toBe(owner);
}));

// The probe timeouts below (5 s) leave a busy machine time to start the fake provider, which each test then inspects.
test("availability timeout terminates a provider that ignores SIGTERM", () => withOldMark(() => {
  const dir = mkdtempSync(join(tmpdir(), "quota-ignore-term-")), bin = join(dir, "provider.py"), ready = join(dir, "ready");
  writeFileSync(bin, `#!/usr/bin/env python3\nimport os,signal,time,pathlib\nsignal.signal(signal.SIGTERM,signal.SIG_IGN)\npathlib.Path(${JSON.stringify(ready)}).write_text(str(os.getpid()))\ntime.sleep(60)\n`); chmodSync(bin, 0o755);
  const start = Date.now();
  expect(recheckProvider("codex", bin, undefined, 5_000)).toBe(false);
  expect(existsSync(ready)).toBe(true);
  // Include bounded supervisor startup/cleanup and scheduling tolerance; still far short of the provider's own 60 s.
  expect(Date.now() - start).toBeLessThan(25_000);
  const state = spawnSync("ps", ["-o", "stat=", "-p", readFileSync(ready, "utf8")], { encoding: "utf8" }).stdout.trim();
  expect(state === "" || state.startsWith("Z")).toBe(true);
  expect(outOfQuota("codex")).toBe(true);
}));

test("a dead directory owner is recovered while a living directory owner is preserved", () => withOldMark(file => {
  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  expect(dead.status).toBe(0);
  const lock = `${file}.lock`, owner = join(lock, "owner-dead.json");
  mkdirSync(lock); writeFileSync(owner, JSON.stringify({ host: hostname(), pid: dead.pid, token: "dead" }));
  const old = new Date(Date.now() - 60_000); utimesSync(owner, old, old);
  markOutOfQuota("codex", "replacement", new Date(Date.now() + 86_400_000));
  expect(JSON.parse(readFileSync(file, "utf8")).codex.reason).toBe("replacement");
  expect(existsSync(lock)).toBe(false);
  mkdirSync(lock); const live = join(lock, "owner-alive.json");
  writeFileSync(live, JSON.stringify({ host: hostname(), pid: process.pid, token: "alive" })); utimesSync(live, old, old);
  expect(() => markOutOfQuota("codex", "wrong", new Date(Date.now() + 86_400_000))).toThrow("quota lock unavailable");
  expect(existsSync(live)).toBe(true);
  expect(JSON.parse(readFileSync(file, "utf8")).codex.reason).toBe("replacement");
}));

test("two actual processes share one probe lease", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quota-two-processes-")), file = join(dir, "quota.json"), calls = join(dir, "calls");
  writeFileSync(file, JSON.stringify({ codex: { at: new Date(Date.now() - 3_600_000).toISOString(), until: new Date(Date.now() + 86_400_000).toISOString(), reason: "old" } }));
  const script = join(dir, "probe.ts");
  const module = join(import.meta.dir, "../scripts/workflow-quota.ts");
  writeFileSync(script, `import {revalidateQuota} from ${JSON.stringify(module)}; import {appendFileSync} from 'node:fs'; revalidateQuota('codex',()=>{appendFileSync(${JSON.stringify(calls)},'probe\\n'); Bun.sleepSync(300); return {available:true};});`);
  const env = { ...process.env, ORCA_WORKFLOW_QUOTA_FILE: file };
  const processes = [Bun.spawn([process.execPath, script], { env, stdout: "pipe", stderr: "pipe" }), Bun.spawn([process.execPath, script], { env, stdout: "pipe", stderr: "pipe" })];
  expect(await Promise.all(processes.map(p => p.exited))).toEqual([0, 0]);
  expect(readFileSync(calls, "utf8")).toBe("probe\n");
  expect(JSON.parse(readFileSync(file, "utf8")).codex).toBeUndefined();
});

test("probe timeout also stops the provider launcher's child process", () => withOldMark(() => {
  const dir = mkdtempSync(join(tmpdir(), "quota-launcher-child-")), bin = join(dir, "launcher.py"), pidFile = join(dir, "child-pid");
  const child = `import os,time,pathlib; pathlib.Path(${JSON.stringify(pidFile)}).write_text(str(os.getpid())); time.sleep(60)`;
  writeFileSync(bin, `#!/usr/bin/env python3\nimport subprocess,sys\np=subprocess.Popen([sys.executable,'-c',${JSON.stringify(child)}])\np.wait()\n`); chmodSync(bin, 0o755);
  try {
    expect(recheckProvider("codex", bin, undefined, 5_000)).toBe(false);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
    expect(state === "" || state.startsWith("Z")).toBe(true);
    expect(outOfQuota("codex")).toBe(true);
  } finally {
    if (existsSync(pidFile)) { try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* already gone */ } }
  }
}));

test("outer timeout stops the provider even when its supervisor is suspended", () => withOldMark(() => {
  const dir = mkdtempSync(join(tmpdir(), "quota-stopped-supervisor-")), bin = join(dir, "provider.py"), pidFile = join(dir, "pid");
  writeFileSync(bin, `#!/usr/bin/env python3\nimport os,signal,time,pathlib\npathlib.Path(${JSON.stringify(pidFile)}).write_text(str(os.getpid()))\nos.kill(os.getppid(),signal.SIGSTOP)\ntime.sleep(60)\n`); chmodSync(bin, 0o755);
  try {
    expect(recheckProvider("codex", bin, undefined, 5_000)).toBe(false);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
    expect(state === "" || state.startsWith("Z")).toBe(true);
    expect(outOfQuota("codex")).toBe(true);
  } finally {
    if (existsSync(pidFile)) { try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* gone */ } }
  }
}));

test("a successful probe clears only its mark and cleans up a background child", () => withOldMark(() => {
  const dir = mkdtempSync(join(tmpdir(), "quota-success-child-")), bin = join(dir, "provider.py"), pidFile = join(dir, "pid");
  writeFileSync(bin, `#!/usr/bin/env python3\nimport subprocess,sys,json,re,pathlib\ntext=sys.stdin.read()\np=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,stdin=subprocess.DEVNULL)\npathlib.Path(${JSON.stringify(pidFile)}).write_text(str(p.pid))\nnonce=re.search(r'"nonce"\\s*:\\s*"([^"\\n]+)"',text).group(1)\nargs=sys.argv[1:]\npathlib.Path(args[args.index('-o')+1]).write_text(json.dumps({'available':True,'nonce':nonce}))\n`); chmodSync(bin, 0o755);
  try {
    expect(recheckProvider("codex", bin, undefined, 15_000)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
    expect(state === "" || state.startsWith("Z")).toBe(true);
    expect(outOfQuota("codex")).toBe(false);
    expect(outOfQuota("claude")).toBe(true);
  } finally {
    if (existsSync(pidFile)) { try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* gone */ } }
  }
}));

test("a probe answer with a sentence before its JSON still counts as available", () => withOldMark(() => {
  const dir = mkdtempSync(join(tmpdir(), "quota-chatty-")), bin = join(dir, "provider.py");
  writeFileSync(bin, `#!/usr/bin/env python3\nimport sys,json,re,pathlib\ntext=sys.stdin.read()\nnonce=re.search(r'"nonce"\\s*:\\s*"([^"\\n]+)"',text).group(1)\nargs=sys.argv[1:]\npathlib.Path(args[args.index('-o')+1]).write_text('Here it is.\\n\\n'+json.dumps({'available':True,'nonce':nonce}))\n`);
  chmodSync(bin, 0o755);
  expect(recheckProvider("codex", bin, undefined, 15_000)).toBe(true);
  expect(outOfQuota("codex")).toBe(false);
}));

// A stale shared mark must not permanently suppress a currently usable fallback.
// Only the external provider is substituted; selection, quota files and judge are real.
test("a stale Codex mark is revalidated before refusing the actual read-only fallback", () => {
  const dir = mkdtempSync(join(tmpdir(), "quota-revalidation-"));
  const quota = join(dir, "quota.json"), calls = join(dir, "codex-calls.jsonl");
  const at = new Date(Date.now() - 4 * 3_600_000).toISOString();
  const until = new Date(Date.now() + 7 * 86_400_000).toISOString();
  writeFileSync(quota, JSON.stringify({ claude: { at, until, reason: "prior weekly limit" }, codex: { at, until, reason: "prior usage limit" } }));
  const claude = join(dir, "claude.py"), codex = join(dir, "codex.py");
  writeFileSync(claude, `#!/usr/bin/env python3
import sys,json
sys.stdin.read()
print(json.dumps({'is_error':True,'result':"You've hit your weekly limit"}))
sys.exit(1)
`);
  writeFileSync(codex, `#!/usr/bin/env python3
import sys,json,re,pathlib
args=sys.argv[1:]
if args and args[0]=='sandbox': sys.exit(1)
text=sys.stdin.read()
with pathlib.Path(${JSON.stringify(calls)}).open('a') as f: f.write(json.dumps({'args':args,'prompt':text})+'\\n')
nonce=re.search(r'"nonce"\\s*:\\s*"([^"\\n]+)"',text)
answer={'available':True,'nonce':nonce.group(1)} if nonce else {'ok':True}
if '-o' in args: pathlib.Path(args[args.index('-o')+1]).write_text(json.dumps(answer))
else: print(json.dumps(answer))
`);
  chmodSync(claude, 0o755); chmodSync(codex, 0o755);
  const settings = { ORCA_WORKFLOW_QUOTA_FILE: quota, ORCA_WORKFLOW_JUDGE_BIN: claude, ORCA_WORKFLOW_JUDGE_CODEX_BIN: codex };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  try {
    let answer: unknown;
    try { answer = judge("Return {\"ok\":true} after reading this material", { material: "one bounded fixture" }, { timeoutMs: 10_000 }); }
    catch (error) { answer = { error: String(error) }; }
    expect(answer).toEqual({ ok: true });
    expect(outOfQuota("codex")).toBe(false);
    expect(outOfQuota("claude")).toBe(true);
    const actual = readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(actual).toHaveLength(2); // one bounded availability request, then the genuine reader request
    expect(actual[1].prompt).toContain("one bounded fixture");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
