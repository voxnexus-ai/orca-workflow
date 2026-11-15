#!/usr/bin/env bun
// Stands in for the judging agent in tests: ORCA_WORKFLOW_JUDGE_ANSWER forces an answer; otherwise a
// unit test log is read the simple way a person would, enough to drive the runner's own logic.
const prompt = await new Response(Bun.stdin.stream()).text();
// A test can read what the reader was shown, and how it was started (its arguments and where it ran).
if (process.env.ORCA_WORKFLOW_FAKE_PROMPT_LOG) require("node:fs").appendFileSync(process.env.ORCA_WORKFLOW_FAKE_PROMPT_LOG, prompt + "\n=====\n");
if (process.env.ORCA_WORKFLOW_FAKE_ARGS_LOG) require("node:fs").appendFileSync(process.env.ORCA_WORKFLOW_FAKE_ARGS_LOG, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), additionalDirsInstructions: process.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD,
  // Material handed over as files: what each file holds, read the way the agent would.
  files: [...prompt.matchAll(/in full in (\S+): read all/g)].map(match => require("node:fs").readFileSync(match[1], "utf8")) }) + "\n");
const section = (name: string) => prompt.split(`=== ${name} ===\n`)[1]?.split("\n=== ")[0] ?? "";
let answer: unknown = process.env.ORCA_WORKFLOW_JUDGE_ANSWER ? JSON.parse(process.env.ORCA_WORKFLOW_JUDGE_ANSWER) : undefined;
// What code changed after the review needs, and the review of only that change, can be forced separately.
if (!answer && prompt.includes("After the code review of this branch passed") && process.env.ORCA_WORKFLOW_FAKE_DISPOSITION) answer = { decision: process.env.ORCA_WORKFLOW_FAKE_DISPOSITION, reason: "set by the test",
  ...(process.env.ORCA_WORKFLOW_FAKE_REACH && prompt.includes('Put that under "reach"') ? { reach: JSON.parse(process.env.ORCA_WORKFLOW_FAKE_REACH) } : {}),
  ...(process.env.ORCA_WORKFLOW_FAKE_INLINE_REVIEW && prompt.includes('under "review" as') ? { review: JSON.parse(process.env.ORCA_WORKFLOW_FAKE_INLINE_REVIEW) } : {}) };
if (!answer && prompt.includes("You review only the change below") && process.env.ORCA_WORKFLOW_FAKE_CHANGE_REVIEW) answer = JSON.parse(process.env.ORCA_WORKFLOW_FAKE_CHANGE_REVIEW);
if (!answer && prompt.includes("unit test command")) {
  const log = `${section("stdout")}\n${section("stderr")}`;
  const number = (pattern: RegExp) => [...log.matchAll(pattern)].reduce((sum, match) => sum + Number(match[1]), 0);
  let run = number(/^(?:#|ℹ) tests (\d+)$/gm) + number(/\b(\d+) passed\b/g) + number(/^\s*(\d+) pass$/gm);
  let failed = number(/^(?:#|ℹ) fail (\d+)$/gm) + number(/\b(\d+) failed\b/g) + number(/^\s*(\d+) fail$/gm);
  run += failed && !/^(?:#|ℹ) tests/m.test(log) ? failed : 0;
  if (/^> Task (?:\S*:)?test\S*(?: UP-TO-DATE)?$/m.test(log)) run += 1;
  const cause = run ? "none" : /not found|No such file|unknown option/i.test(log) || !log.trim() ? "command" : "code";
  answer = { tests_run: run, failed, cause, reason: "counted by the test stand-in" };
}
if (!answer && prompt.includes("hands in one implementation work package")) {
  const note = section("hand-in");
  answer = /\b(done|complete[d]?|succeeded|finished)\b/i.test(note) && !/\b(fail(ed)?|blocked|unfinished|partly|waiting)\b/i.test(note) ? { finished: true, reason: "read by the stand-in" }
    : /\b(fail(ed)?|blocked|unfinished|partly)\b/i.test(note) ? { finished: false, reason: "read by the stand-in" } : { finished: null };
}
// A reading asked to name what it read names every section it was shown, unless a test says it skipped some.
if (answer && typeof answer === "object" && prompt.includes('add "read": [') && !("read" in (answer as object)) && !process.env.ORCA_WORKFLOW_FAKE_READ_NOTHING &&
  !(process.env.ORCA_WORKFLOW_FAKE_FIRST_READ_NOTHING && !prompt.includes("The previous answer did not list every changed file")))
  answer = { ...(answer as object), read: [...prompt.matchAll(/^=== (.+) ===$/gm)].map(match => match[1]) };
console.log(JSON.stringify({ result: JSON.stringify(answer ?? { unclear: true }) }));
