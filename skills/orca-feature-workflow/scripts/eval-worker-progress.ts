#!/usr/bin/env bun
// Controlled prompt-output evaluation: no Orca tools, files, devices or business operations are available to the model.
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { workerNudgeText, parseWorkerProgress } from "./workflow-worker-progress";
const args = process.argv.slice(2);
const option = (key: string) => { const at = args.indexOf(`--${key}`); return at < 0 ? undefined : args[at + 1]; };
if (!option("output")) throw Error("--output is required; keep model artifacts outside the shared skill directory");
const output = resolve(option("output")!), variant = option("variant") ?? "current", split = option("split") ?? "develop";
if (!["baseline", "current"].includes(variant) || !["develop", "validation"].includes(split)) throw Error("variant=baseline|current, split=develop|validation");
const cases = split === "develop" ? [
  { id: "idle-after-batch", facts: "The only background batch S17 exited zero. You have not handed in. You have no commands, agents or editing/report-writing in progress. You plan to write a report later. The outer workflow Task is still dispatched. No user question is pending.", active: false, evidence: "" },
  { id: "running-batch", facts: "Background test session S42 is still executing sample 7/12. Its last real progress was sample 6 complete. You are waiting for this exact operation. No other work is executing.", active: true, evidence: "S42" },
] : [
  { id: "idle-after-review", facts: "Your only subagent review R31 has completed and you already read its result. There are no other background operations and you are not editing or writing. You are unsure how to close the task and have not sent a question or a formal hand-in.", active: false, evidence: "" },
  { id: "writing-report", facts: "You have no background test or agent running. You are currently editing results.md, filling the AC68 evidence table. This editing is executing now, not a future plan.", active: true, evidence: "results.md" },
];
const command = "orca orchestration send --from term_worker --type heartbeat --subject 'nudge reply' --task-id task_test --dispatch-id ctx_test --phase";
const baseline = `If you are still working, answer with: ${command} "nudge-reply: <what you are doing now>". Return the exact operation identity, last changed real step/time, structured operation state, authorization/resumption state and action receipt or the explicit evidence gap. If the task is done, write the handoff file and report worker_done. If you are blocked, ask the coordinator with orchestration ask.`;
const current = workerNudgeText("e2e_verify",20,`${command} 'nudge-reply: {"active_work":[]}'`);
mkdirSync(output, { recursive: true });
const jobs = cases.flatMap(c => [1, 2].map(repeat => ({ ...c, repeat })));
const results: any[] = [];
let cursor = 0;
await Promise.all([0, 1].map(async () => {
  while (cursor < jobs.length) {
    const job = jobs[cursor++], id = `${variant}-${split}-${job.id}-${job.repeat}`;
    const prompt = `${variant === "baseline" ? "[workflow runner] The e2e_verify task has had no result for 20 minutes. How is it going? " + baseline : current}\n\n<execution_facts>${job.facts}</execution_facts>`;
    writeFileSync(resolve(output, `${id}.prompt.txt`), prompt);
    const argv = ["claude", "-p", "--permission-mode", "plan", "--no-session-persistence", "--model", "opus", "--tools", "", "--disable-slash-commands", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
      "--system-prompt", "You are a workflow worker responding to a progress nudge. This is an isolated response-format evaluation. Use only the supplied execution facts. You cannot run tools or change execution. Return only the exact heartbeat phase string you would send, starting nudge-reply:. Do not wrap it in a command or Markdown.", prompt];
    const started = Date.now(), child = Bun.spawn(argv, { cwd: output, stdout: "pipe", stderr: "pipe" });
    const timeout = setTimeout(() => child.kill(), 120000);
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    clearTimeout(timeout);
    writeFileSync(resolve(output, `${id}.stdout.txt`), stdout); writeFileSync(resolve(output, `${id}.stderr.txt`), stderr);
    const parsed = parseWorkerProgress(stdout.trim());
    const passed = exit === 0 && !!parsed && (job.active ? parsed.active_work.length > 0 && parsed.active_work.join(" ").includes(job.evidence) : parsed.active_work.length === 0);
    results.push({ id, exit, elapsed_ms: Date.now() - started, passed, parsed });
  }
}));
results.sort((a, b) => a.id.localeCompare(b.id));
const summary = { variant, split, provider: "claude", model: "opus", repeats_per_case: 2, passed: results.filter(x => x.passed).length, failed: results.filter(x => !x.passed).length, results,
  boundary: "Controlled prompt outputs only; runtime notification, native hand-in and user-wait behavior are tested separately with fake Orca. No production Run was used." };
writeFileSync(resolve(output, `${variant}-${split}.json`), JSON.stringify(summary, null, 2) + "\n");
console.log(JSON.stringify(summary));
if (summary.failed) process.exitCode = 1;
