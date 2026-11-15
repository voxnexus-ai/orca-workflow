import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// These responses model the actual failure receipt: the agent exited but its
// launcher terminal remained writable. Assertions concern our input/ownership
// decisions, not whether the fake terminal itself exists.
function failedHandoff(mode: "exited" | "not_ready", killed = true) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-handoff-readiness-"));
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "r"]).exitCode).toBe(0);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_old", worktree: dir, poll_seconds: 1 }));
  writeFileSync(join(dir, "coordinator-handoff.md"), "# Existing Run; never create product Tasks\n");
  const calls = join(dir, "calls.jsonl"), fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/usr/bin/env python3
import json,sys
args=sys.argv[1:]
with open(${JSON.stringify(calls)}, 'a') as f: f.write(json.dumps(args)+'\\n')
action=args[:2]
if action==['terminal','create']: result={'terminal':{'handle':'term_new'}}
elif action==['terminal','wait']:
    result={'wait':{'handle':'term_new','condition':'tui-idle','satisfied':False,'status':${JSON.stringify(mode === "exited" ? "exited" : "running")},'exitCode':${mode === "exited" ? "1" : "None"}}}
elif action==['terminal','show']: result={'terminal':{'handle':'term_new','connected':True,'writable':True,'agentIdentity':None}}
elif action==['terminal','close']: result={'close':{'ptyKilled':${killed ? "True" : "False"}}}
elif action==['orchestration','run-show']: result={'run':{'coordinator_handle':'term_old'}}
else: result={}
print(json.dumps({'ok':True,'result':result}))
`);
  chmodSync(fake, 0o755);
  const result = Bun.spawnSync([process.execPath, runner, "handoff", "--run-dir", dir, "--to", "codex"], {
    env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_DISPATCH_STARTUP_SECONDS: "0", ORCA_WORKFLOW_HANDOFF_WAIT_SECONDS: "0" },
  });
  return { result, config: JSON.parse(readFileSync(join(dir, "runner.json"), "utf8")),
    calls: readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line)) as string[][] };
}

test("handoff bootstrap exit leaves the old owner and never types into its surviving shell", () => {
  const { result, config, calls } = failedHandoff("exited");
  expect(result.exitCode).toBe(1);
  expect(config.coordinator).toBe("term_old");
  expect(calls.filter(args => args[0] === "terminal" && args[1] === "send")).toHaveLength(0);
  expect(calls.filter(args => args[0] === "orchestration" && args[1] === "task-create")).toHaveLength(0);
});

test("handoff without affirmative readiness sends no takeover text", () => {
  const { result, calls } = failedHandoff("not_ready");
  expect(result.exitCode).toBe(1);
  expect(calls.filter(args => args[0] === "terminal" && args[1] === "send")).toHaveLength(0);
});

test("failed handoff reports uncertain cleanup instead of claiming its new terminal was closed", () => {
  const { result, calls } = failedHandoff("exited", false);
  expect(result.exitCode).toBe(1);
  expect(calls.some(args => args[0] === "terminal" && args[1] === "close")).toBe(true);
  expect(result.stderr.toString()).toContain("cleanup could not confirm");
});
