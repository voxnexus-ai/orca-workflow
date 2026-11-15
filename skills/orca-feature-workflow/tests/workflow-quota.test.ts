import { test, expect } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markOutOfQuota, outOfQuota, quotaLimitIn } from "../scripts/workflow-quota";
import { stageAgent } from "../scripts/workflow-agents";
import { judge } from "../scripts/workflow-judge";

test("an agent's own limit message is a limit, with the time it resets; a usage warning or the words elsewhere are not", () => {
  // 12:00 UTC on 6 October; times given without a zone are read in this machine's, so these name one.
  const now = new Date(Date.UTC(2026, 9, 6, 12, 0));
  const at = (text: string) => quotaLimitIn(text, now)?.until.toISOString();
  expect(quotaLimitIn("You've used 93% of your weekly limit · resets Oct 9, 9pm (UTC)", now)).toBeUndefined();
  // The same words in other output (a grep hit, a test file on screen) are not the agent's message.
  expect(quotaLimitIn('scripts/workflow-quota.ts:29: "usage limit reached" (UTC)', now)).toBeUndefined();
  expect(quotaLimitIn('  expect(quotaLimitIn("Claude usage limit reached. Your limit will reset at 5pm."))', now)).toBeUndefined();
  expect(quotaLimitIn("stream error: exceeded retry limit, last status: 429 Too Many Requests", now)).toBeUndefined();
  // Only the agent's latest lines count.
  expect(quotaLimitIn(["⎿  You've hit your limit · resets 5pm (UTC)", ...Array(10).fill("working on it")].join("\n"), now)).toBeUndefined();
  // In the zone it names.
  expect(at("…\n⎿  You've hit your limit · resets 11pm (Asia/Singapore)\n❯")).toBe("2026-10-06T15:00:00.000Z");
  expect(at("⎿  You've hit your limit · resets 5pm (UTC)")).toBe("2026-10-06T17:00:00.000Z");
  // A time passed within the last hours has reset already (the screen is read a while after the message); else tomorrow.
  expect(at("⎿  You've hit your limit · resets 11am (UTC)")).toBe("2026-10-06T11:00:00.000Z");
  expect(at("⎿  You've hit your limit · resets 3am (UTC)")).toBe("2026-10-07T03:00:00.000Z");
  // The reset on its own line counts, not an earlier warning's.
  expect(at("You've used 90% of your weekly limit · resets Oct 9, 9pm (UTC)\n⎿  5-hour limit reached ∙ resets 3pm (UTC)")).toBe("2026-10-06T15:00:00.000Z");
  expect(at("Weekly limit reached · resets Oct 9, 9pm (UTC)")).toBe("2026-10-09T21:00:00.000Z");
  // Codex: a date with its ordinal and year, or a span.
  expect(at("■ You've hit your usage limit. Upgrade to Pro or try again at Oct 9th, 2026 9:05 PM (UTC).")).toBe("2026-10-09T21:05:00.000Z");
  expect(at("■ You've hit your usage limit. Try again in 4 days 2 hours.")).toBe(new Date(now.getTime() + (4 * 24 + 2) * 3_600_000).toISOString());
  // On the reset day's offset, not today's: New York in winter is UTC-5.
  expect(quotaLimitIn("Weekly limit reached · resets Mar 10, 9pm (America/New_York)", new Date(Date.UTC(2026, 2, 1, 12)))!.until.toISOString()).toBe("2026-03-11T01:00:00.000Z");
  expect(quotaLimitIn("Weekly limit reached · resets Mar 1, 9pm (America/New_York)", new Date(Date.UTC(2026, 2, 1, 12)))!.until.toISOString()).toBe("2026-03-02T02:00:00.000Z");
  expect(at("ERROR: You've hit your usage limit.")).toBe(new Date(now.getTime() + 3_600_000).toISOString()); // no time given: an hour
});

test("the configured agent stays first; the other takes over only while it is out of quota", () => {
  const workflow = { defaults: { agent_fallback_models: { claude: "opus", codex: "sol-x" } }, agents: {
    PM: { provider: "claude", model: "fable", stages: ["spec"] },
    RD: { provider: "codex", model: "sol-x", stages: ["implement"] },
  } };
  expect(stageAgent(workflow, undefined, "spec")).toEqual({ agent: "claude", model: "fable" });
  expect(stageAgent(workflow, undefined, "spec", agent => agent === "claude")).toEqual({ agent: "codex", model: "sol-x", fallback: true });
  expect(stageAgent(workflow, undefined, "implement", agent => agent === "codex")).toEqual({ agent: "claude", model: "opus", fallback: true });
  // Both out: nothing is dispatched.
  expect(() => stageAgent(workflow, undefined, "spec", () => true)).toThrow("both agents are out of quota");
});

test("the outside reader goes to Codex when Claude says it is out of quota, and every Run then knows", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-quota-judge-"));
  process.env.ORCA_WORKFLOW_QUOTA_FILE = join(dir, "quota.json");
  const claude = join(dir, "claude"), codex = join(dir, "codex");
  writeFileSync(claude, `#!/bin/sh\ncat > /dev/null\necho '{"is_error":true,"result":"Claude usage limit reached."}'\nexit 1\n`);
  // A stand-in Codex: writes its answer where -o says.
  writeFileSync(codex, `#!/bin/sh\ncat > /dev/null\nwhile [ "$1" != "-o" ]; do shift; done\necho '{"small": true, "reason": "read by codex"}' > "$2"\n`);
  chmodSync(claude, 0o755); chmodSync(codex, 0o755);
  const before = { bin: process.env.ORCA_WORKFLOW_JUDGE_BIN, codex: process.env.ORCA_WORKFLOW_JUDGE_CODEX_BIN };
  process.env.ORCA_WORKFLOW_JUDGE_BIN = claude; process.env.ORCA_WORKFLOW_JUDGE_CODEX_BIN = codex;
  try {
    expect(judge<any>("is it small?", { a: "x" })).toEqual({ small: true, reason: "read by codex" });
    expect(outOfQuota("claude")).toBe(true);
    // Marked: the next reading goes to Codex straight away.
    writeFileSync(claude, "#!/bin/sh\nexit 99\n");
    expect(judge<any>("again?", { a: "x" }).reason).toBe("read by codex");
    markOutOfQuota("claude", "reset", new Date(Date.now() - 1000));
    expect(outOfQuota("claude")).toBe(false);
  } finally {
    for (const [name, value] of [["ORCA_WORKFLOW_JUDGE_BIN", before.bin], ["ORCA_WORKFLOW_JUDGE_CODEX_BIN", before.codex]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    delete process.env.ORCA_WORKFLOW_QUOTA_FILE;
  }
});

test("without a sandbox Codex can start, the reader runs without one, told to change nothing, and reads none of the user's Codex settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-quota-sandbox-"));
  process.env.ORCA_WORKFLOW_QUOTA_FILE = join(dir, "quota.json");
  markOutOfQuota("claude", "limit", new Date(Date.now() + 3_600_000));
  const codex = join(dir, "codex"), calls = join(dir, "calls");
  // A stand-in Codex in a container: its sandbox cannot start (asked with a bare command); a reading answers.
  writeFileSync(codex, `#!/bin/sh
if [ "$1" = sandbox ]; then echo "bwrap: No permissions to create a new namespace" >&2; exit 1; fi
input=$(cat)
echo "$* | $(echo "$input" | head -1)" >> ${calls}
while [ "$1" != "-o" ]; do shift; done
echo '{"small": true, "reason": "read"}' > "$2"
`);
  chmodSync(codex, 0o755);
  const before = process.env.ORCA_WORKFLOW_JUDGE_CODEX_BIN;
  process.env.ORCA_WORKFLOW_JUDGE_CODEX_BIN = codex;
  try {
    expect(judge<any>("is it small?", { a: "x" })).toEqual({ small: true, reason: "read" });
    const [only, ...more] = readFileSync(calls, "utf8").trim().split("\n");
    expect(more).toEqual([]);
    expect(only).toContain("--ignore-user-config");
    expect(only).toContain('sandbox_mode="danger-full-access"');
    expect(only).toContain("You are a read-only reader: do not create, edit or delete any file");
    // Where the sandbox starts, the reading runs in it read-only.
    writeFileSync(codex, readFileSync(codex, "utf8").replace('exit 1; fi', 'exit 0; fi').replace('echo "bwrap: No permissions to create a new namespace" >&2; ', ''));
    expect(judge<any>("is it small?", { a: "x" }).reason).toBe("read");
    const sandboxedCall = readFileSync(calls, "utf8").trim().split("\n")[1];
    expect(sandboxedCall).toContain("--sandbox read-only");
    expect(sandboxedCall).not.toContain("You are a read-only reader");
  } finally {
    if (before === undefined) delete process.env.ORCA_WORKFLOW_JUDGE_CODEX_BIN; else process.env.ORCA_WORKFLOW_JUDGE_CODEX_BIN = before;
    delete process.env.ORCA_WORKFLOW_QUOTA_FILE;
  }
});
