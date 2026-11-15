#!/usr/bin/env bun
// QA's open calls, judged as the PM would: an item QA could not settle itself (does this result meet the user's need?)
// goes to a short-lived, read-only reader that judges it against the user's words and the Spec and does nothing else.
// What it leaves open is the user's call; what it did not answer, the coordinator judges first.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { judge } from "./workflow-judge";

type Item = { id: string; criterion: string; observed: string; why_unsure: string; evidence?: string };
// answered: the PM gave this verdict itself; false means no reading came back for the item, not that the PM left it open.
type Judgment = { id: string; verdict: "meets" | "not_met" | "unsure"; answered: boolean; reason: string };
const VERDICTS = ["meets", "not_met", "unsure"];
// Minutes, not the half hour a review reading may take, and one try: QA is waiting on the answer.
const TIMEOUT_MS = Number(process.env.ORCA_WORKFLOW_PM_JUDGE_TIMEOUT_MS) || 300_000;

const fail = (message: string): never => { console.error(message); process.exit(1); };
const arg = (name: string) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : undefined; };
const key = (id: unknown) => String(id ?? "").trim();

export function pmJudge(runDir: string, items: Item[]): { judgments: Judgment[]; file: string } {
  const state = JSON.parse(readFileSync(resolve(runDir, "workflow-state.json"), "utf8"));
  // The Spec as the user approved it (its copy kept at acceptance), not a file edited since.
  const entry = state.artifacts?.spec, copy = entry?.sha256 ? resolve(runDir, "accepted", `spec-${entry.sha256.slice(0, 16)}${extname(entry.path)}`) : "";
  const spec = copy && existsSync(copy) ? copy : entry?.path;
  // What the user said after the Spec and still holds: answers to questions, approved requirement changes (a rejected one is
  // no requirement), and bugs and changes to land once applied. QA tests against these too.
  const questions = resolve(runDir, "questions");
  const answered = existsSync(questions) ? readdirSync(questions).filter(name => name.endsWith(".json")).flatMap(name => {
    try { const q = JSON.parse(readFileSync(resolve(questions, name), "utf8")); return q.route === "user" && q.answer ? [{ question: q.text, answer: q.answer }] : []; } catch { return []; }
  }) : [];
  const later = { clarifications: state.clarifications ?? [], user_answers_to_worker_questions: answered,
    approved_changes: (state.changes ?? []).filter((change: any) => ["change_develop", "change_rereview"].includes(change.decision)).map((change: any) => change.text),
    bugs_and_changes_to_land: (state.bugs ?? []).filter((bug: any) => bug.applied_at).map((bug: any) => ({ kind: bug.kind ?? "bug", text: bug.text })) };
  let raw: any = {}, failure = "";
  try {
    raw = judge("You are the product manager who wrote this Run's Spec. QA tested the delivered work and could not settle the items below by itself. " +
      "Judge each item, and do nothing else: no testing, planning or proposed fixes. Judge by whether the user's need, as the user's words and the Spec state it, is met by what was observed, " +
      "the way the user would see the result; not by whether a fixed rule, one expected answer, the wording or a particular path was followed. " +
      "What the user said later (answers, approved changes, changes to land, bugs they reported) wins over the Spec where they differ. " +
      "Add no requirement that neither the acceptance criteria nor the user's words state. " +
      "Stay strict where the user's words or the Spec draw a hard line: consent before sending, paying or booking anything; leaking information; stating a false fact; data, recovery and other contracts; " +
      "breaking a condition the user stated (budget, deadline, quantity and the like). Answer unsure only when the user's words and the Spec truly leave it open, so that it is the user's call. " +
      'Answer {"judgments": [{"id": "the item id", "verdict": "meets|not_met|unsure", "reason": "one or two plain sentences, in Chinese"}]}.',
      { "the user's request": String(state.request ?? ""), Spec: spec && existsSync(spec) ? readFileSync(spec, "utf8") : "(no Spec in this Run)",
        "what the user said later": JSON.stringify(later, null, 2), "items QA could not settle": JSON.stringify(items, null, 2) },
      { dirs: [runDir], timeoutMs: TIMEOUT_MS, once: true });
  } catch (error) { failure = (error as Error).message; }
  const list: any[] = Array.isArray(raw?.judgments) ? raw.judgments : [];
  if (!failure && !Array.isArray(raw?.judgments)) failure = "答复里没有逐条判断";
  const given = new Map(list.filter(j => j && VERDICTS.includes(String(j.verdict))).map(j => [key(j.id), j]));
  // An item without a judgment is left open: never taken as met.
  const judgments = items.map(item => {
    const j = given.get(key(item.id));
    return j ? { id: item.id, verdict: j.verdict as Judgment["verdict"], answered: true, reason: String(j.reason ?? "") }
      : { id: item.id, verdict: "unsure" as const, answered: false, reason: failure ? `PM 判断没有给出可用答复（${failure.slice(0, 200)}）` : "PM 没有给出这一条的判断" };
  });
  const dir = resolve(runDir, "pm-judgments");
  mkdirSync(dir, { recursive: true });
  const file = resolve(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, JSON.stringify({ items, judgments, at: new Date().toISOString() }, null, 2) + "\n");
  return { judgments, file };
}

if (import.meta.main) {
  const usage = "usage: workflow-pm-judge.ts --run-dir DIR --items FILE";
  const runDir = resolve(arg("run-dir") ?? fail(usage));
  if (!existsSync(resolve(runDir, "workflow-state.json"))) fail(`no workflow-state.json in ${runDir}: --run-dir must be the Run directory`);
  let items: Item[] = [];
  try { items = JSON.parse(readFileSync(arg("items") ?? fail(usage), "utf8")); } catch (error) { fail(`--items must be a readable JSON file: ${(error as Error).message}`); }
  if (!Array.isArray(items) || !items.length) fail("--items must hold a JSON array of at least one item");
  const ids = items.map(item => key(item?.id));
  if (ids.some(id => !id) || new Set(ids).size !== ids.length) fail("every item needs its own non-empty id");
  for (const item of items) for (const field of ["criterion", "observed", "why_unsure"] as const)
    if (typeof item[field] !== "string" || !item[field].trim()) fail(`item ${item.id} needs ${field} as text`);
  console.log(JSON.stringify(pmJudge(runDir, items)));
}
