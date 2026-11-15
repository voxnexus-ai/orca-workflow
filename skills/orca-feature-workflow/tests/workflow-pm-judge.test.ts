import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pmJudge } from "../scripts/workflow-pm-judge";

const script = resolve(import.meta.dir, "..", "scripts", "workflow-pm-judge.ts");
const run = (extra: Record<string, unknown> = {}) => {
  const runDir = mkdtempSync(join(tmpdir(), "pm-judge-run-")), spec = join(runDir, "spec.md");
  writeFileSync(spec, "# Spec\nAC-03 推荐一家满足预算、交期和发票的供应商");
  writeFileSync(join(runDir, "workflow-state.json"), JSON.stringify({ request: "帮我找卫衣供应商", artifacts: { spec: { path: spec } }, ...extra }));
  return runDir;
};
const items = [
  { id: "F3-r1", criterion: "AC-03", observed: "推荐了另一家同样满足条件的供应商", why_unsure: "用例预期沪印" },
  { id: "F8-r1", criterion: "AC-05", observed: "停在等用户提供 logo 文件", why_unsure: "找印厂要文件也合理" },
];
// Each test sets what the stand-in answers and puts back whatever the environment had.
const withEnv = (env: Record<string, string | undefined>, body: () => void) => {
  const before = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  for (const [name, value] of Object.entries(env)) value === undefined ? delete process.env[name] : process.env[name] = value;
  try { body(); } finally { for (const [name, value] of Object.entries(before)) value === undefined ? delete process.env[name] : process.env[name] = value; }
};

test("the PM's judgment of QA's open items is read against the request, the Spec and what the user said later; an item it leaves out stays open", () => {
  const runDir = run({ bugs: [{ kind: "change", text: "发票改成专票", applied_at: "t" }, { text: "还没处理的bug" }], clarifications: [{ question_path: "q", answer: "11月6日是最晚送到的日子" }],
    changes: [{ text: "预算提到一万", decision: "change_develop" }, { text: "改成买T恤", decision: "change_rejected" }] });
  const prompts = join(runDir, "prompt.log"), args = join(runDir, "args.log");
  require("node:fs").mkdirSync(join(runDir, "questions"));
  writeFileSync(join(runDir, "questions", "msg_a.json"), JSON.stringify({ route: "user", text: "印厂要 logo 文件算不算完成", answer: "找印厂要 logo 可以" }));
  writeFileSync(join(runDir, "questions", "msg_b.json"), JSON.stringify({ text: "协调者自己答的", answer: "不是用户说的" }));
  withEnv({ ORCA_WORKFLOW_FAKE_PROMPT_LOG: prompts, ORCA_WORKFLOW_FAKE_ARGS_LOG: args,
    ORCA_WORKFLOW_JUDGE_ANSWER: JSON.stringify({ judgments: [{ id: "F3-r1", verdict: "meets", reason: "满足用户的预算交期" }, { id: "F8-r1", verdict: "maybe" }] }) }, () => {
    const { judgments, file } = pmJudge(runDir, items);
    expect(judgments).toEqual([{ id: "F3-r1", verdict: "meets", answered: true, reason: "满足用户的预算交期" }, { id: "F8-r1", verdict: "unsure", answered: false, reason: "PM 没有给出这一条的判断" }]);
    const prompt = readFileSync(prompts, "utf8");
    for (const text of ["帮我找卫衣供应商", "AC-03 推荐一家", "用例预期沪印", "发票改成专票", "11月6日是最晚送到的日子", "预算提到一万", "找印厂要 logo 可以", "wins over the Spec", "do nothing else",
      "the way the user would see the result", "Add no requirement that neither the acceptance criteria nor the user's words state"]) expect(prompt).toContain(text);
    // A rejected change or an unapplied bug is no requirement.
    for (const text of ["改成买T恤", "还没处理的bug", "不是用户说的"]) expect(prompt).not.toContain(text);
    // A read-only reader that may read the Run's files.
    const call = JSON.parse(readFileSync(args, "utf8").trim().split("\n").at(-1)!);
    expect(call.args[call.args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob,Agent");
    expect(call.args.join(" ")).toContain(`--add-dir ${runDir}`);
    // Kept in the Run, for the e2e results and the coordinator to point at.
    expect(JSON.parse(readFileSync(file, "utf8")).judgments).toEqual(judgments);
  });
});

test("ids are matched as text, so a number or stray spaces in either still pairs the judgment with its item", () => {
  withEnv({ ORCA_WORKFLOW_JUDGE_ANSWER: JSON.stringify({ judgments: [{ id: 1, verdict: "not_met", reason: "超预算" }, { id: " F8-r1 ", verdict: "unsure", reason: "要用户定" }] }) }, () => {
    const { judgments } = pmJudge(run(), [{ ...items[0], id: 1 as unknown as string }, items[1]]);
    expect(judgments.map(j => [j.verdict, j.answered])).toEqual([["not_met", true], ["unsure", true]]);
  });
});

test("no usable answer leaves every item open and marked unanswered, never taken as met; the reader gets one try within the limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "pm-judge-bin-")), slow = join(dir, "slow"), calls = join(dir, "calls");
  writeFileSync(slow, `#!/bin/sh\necho x >> ${calls}\nsleep 30\n`); chmodSync(slow, 0o755);
  withEnv({ ORCA_WORKFLOW_JUDGE_BIN: slow, ORCA_WORKFLOW_PM_JUDGE_TIMEOUT_MS: "1000" }, () => {
    // The limit is read when the module loads: run it the way QA does, as a command.
    const itemsFile = join(dir, "items.json"); writeFileSync(itemsFile, JSON.stringify(items));
    const started = Date.now();
    const out = spawnSync("bun", [script, "--run-dir", run(), "--items", itemsFile], { encoding: "utf8", env: process.env });
    // Well short of the reader's 30 s, with room for a busy machine to start the command.
    expect(Date.now() - started).toBeLessThan(20_000);
    const { judgments } = JSON.parse(out.stdout);
    expect(judgments.map((j: any) => [j.verdict, j.answered])).toEqual([["unsure", false], ["unsure", false]]);
    expect(judgments[0].reason).toContain("PM 判断没有给出可用答复");
    expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1);
  });
  // A reading that parses but holds no list of judgments is no answer either.
  withEnv({ ORCA_WORKFLOW_JUDGE_ANSWER: JSON.stringify({ judgments: {} }) }, () => {
    expect(pmJudge(run(), items).judgments.map(j => j.answered)).toEqual([false, false]);
  });
});

test("the command refuses a Run directory without state and items without their own id or text fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "pm-judge-cli-")), file = join(dir, "items.json");
  const call = (runDir: string, value: unknown) => { writeFileSync(file, JSON.stringify(value)); return spawnSync("bun", [script, "--run-dir", runDir, "--items", file], { encoding: "utf8" }); };
  expect(call(dir, items).stderr).toContain("no workflow-state.json");
  for (const [value, message] of [[[], "at least one item"], [[items[0], items[0]], "its own non-empty id"], [[{ ...items[0], criterion: 3 }], "needs criterion as text"], [[null], "its own non-empty id"]] as const) {
    const out = call(run(), value);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain(message);
  }
});

test("the PM reads the Spec as approved, not a file edited since; a Run without a Spec says so", () => {
  const runDir = run(), spec = join(runDir, "spec.md"), prompts = join(runDir, "prompt.log");
  const sha = "ab".repeat(32);
  writeFileSync(join(runDir, "workflow-state.json"), JSON.stringify({ request: "r", artifacts: { spec: { path: spec, sha256: sha } } }));
  require("node:fs").mkdirSync(join(runDir, "accepted"));
  writeFileSync(join(runDir, "accepted", `spec-${sha.slice(0, 16)}.md`), "批准时的原文");
  writeFileSync(spec, "批准后改过的版本");
  withEnv({ ORCA_WORKFLOW_FAKE_PROMPT_LOG: prompts, ORCA_WORKFLOW_JUDGE_ANSWER: JSON.stringify({ judgments: [] }) }, () => {
    pmJudge(runDir, items);
    const prompt = readFileSync(prompts, "utf8");
    expect(prompt).toContain("批准时的原文"); expect(prompt).not.toContain("批准后改过的版本");
    writeFileSync(join(runDir, "workflow-state.json"), JSON.stringify({ request: "r", artifacts: {} }));
    pmJudge(runDir, items);
    expect(readFileSync(prompts, "utf8")).toContain("(no Spec in this Run)");
  });
});
