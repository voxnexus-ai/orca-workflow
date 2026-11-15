import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { waitForOperation, type WaitSpec } from "../scripts/workflow-wait";

const spec: WaitSpec = { operationId: "own-job", probe: ["unused"], timeoutMs: 100, idleMs: 60, intervalMs: 10, probeTimeoutMs: 20 };
function fake(observations: any[], diagnostic?: any) {
  let now = 0, calls = 0, diagnoses = 0;
  return { deps: { now: () => now, sleep: async (ms: number) => { now += ms; },
    probe: async (_argv: string[], _budget: number, kind: string) => {
      if (kind === "diagnosis") { diagnoses++; return diagnostic; }
      return observations[Math.min(calls++, observations.length - 1)];
    } }, counts: () => ({ now, calls, diagnoses }) };
}
for (const path of ["ordinary-completion", "authorized-resumption"]) test(`${path} ends on actual state despite a different log name`, async () => {
  const initial = path === "authorized-resumption"
    ? [{ operationId: "own-job", state: "awaiting_authorization", authorization: { state: "pending" } },
       { operationId: "own-job", state: "running", authorization: { state: "approved", resumedOperationId: "own-job" } }]
    : [{ operationId: "own-job", state: "running", progress: "started" }];
  const f = fake([...initial,
    { operationId: "own-job", state: "completed", log: path, authorization: { state: "approved" }, action: { state: "unknown" } }]);
  const result = await waitForOperation(spec, f.deps);
  expect(result.outcome).toBe("completed");
  expect(result.observation?.action.state).toBe("unknown"); // task completion is not mail delivery
  expect(f.counts().calls).toBe(initial.length + 1);
});
test("a genuinely running operation times out with its state, never reports success", async () => {
  const f = fake([{ operationId: "own-job", state: "running", progress: "step" }]);
  const result = await waitForOperation({ ...spec, idleMs: 200 }, f.deps);
  expect(result.outcome).toBe("timeout");
  expect(result.observation?.state).toBe("running");
  expect(result.diagnosis.missing).toContain("action receipt");
  expect(f.counts().now).toBe(100);
});
test("heartbeats without a changed step do not postpone the stall deadline", async () => {
  const items = Array.from({ length: 20 }, (_, n) => ({ operationId: "own-job", state: "running", progress: "same step", heartbeat: n }));
  const f = fake(items);
  const result = await waitForOperation(spec, f.deps);
  expect(result.outcome).toBe("stalled");
  expect(f.counts().now).toBe(60);
});
test("timeout makes one fresh diagnostic read of authorization and action, with no retry of the action", async () => {
  const f = fake([{ operationId: "own-job", state: "running" }], { operationId: "own-job", state: "completed", authorization: { state: "approved", resumedOperationId: "own-job" }, action: { state: "unknown" }, evidence: ["action-record.json"] });
  const result = await waitForOperation({ ...spec, diagnose: ["read-only-diagnosis"] }, f.deps);
  expect(result.outcome).toBe("completed");
  expect(result.trigger).toBe("stalled");
  expect(result.observation?.authorization).toEqual({ state: "approved", resumedOperationId: "own-job" });
  expect(result.observation?.action.state).toBe("unknown");
  expect(f.counts().diagnoses).toBe(1);
});
test("another operation's result is rejected instead of completing this waiter", async () => {
  const f = fake([{ operationId: "other-job", state: "completed" }]);
  const result = await waitForOperation(spec, f.deps);
  expect(result.outcome).toBe("probe_error");
  expect(result.error).toContain("operationId");
});
test("claimed action success without a receipt remains unverified", async () => {
  const f = fake([{ operationId: "own-job", state: "completed", action: { state: "succeeded" } }]);
  const result = await waitForOperation(spec, f.deps);
  expect(result.observation?.action.state).toBe("unknown");
  expect(result.diagnosis.missing).toContain("action receipt");
});
test("invalid or unbounded wait settings are refused before a probe runs", async () => {
  const f = fake([{ operationId: "own-job", state: "completed" }]);
  await expect(waitForOperation({ ...spec, timeoutMs: Infinity }, f.deps)).rejects.toThrow("timeoutMs");
  expect(f.counts().calls).toBe(0);
});
test("a hung probe process produces bounded diagnosis and an atomic result file", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-bounded-wait-")), config = join(dir, "wait.json"), output = join(dir, "result.json");
  writeFileSync(config, JSON.stringify({ ...spec, probe: [process.execPath, "-e", "setInterval(() => {}, 1000)"], timeoutMs: 300, idleMs: 200, probeTimeoutMs: 50 }));
  const run = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-wait.ts"), "--spec", config, "--output", output], { timeout: 3000 });
  expect(run.exitCode).toBe(3);
  const result = JSON.parse(readFileSync(output, "utf8"));
  expect(result.outcome).toBe("probe_error");
  expect(result.error).toContain("probe timeout");
  expect(result.operationId).toBe("own-job");
});

test("authorization sampling timestamps cannot masquerade as real progress", async () => {
  const f = fake(Array.from({ length: 20 }, (_, n) => ({ operationId: "own-job", state: "running", authorization: { state: "approved", sampledAt: n } })));
  expect((await waitForOperation(spec, f.deps)).outcome).toBe("stalled");
  expect(f.counts().now).toBe(60);
});
test("a failed fresh diagnosis leaves the original active state and the failure detail visible", async () => {
  const f = fake([{ operationId: "own-job", state: "running" }], { operationId: "wrong", state: "completed" });
  const result = await waitForOperation({ ...spec, diagnose: ["diagnosis"] }, f.deps);
  expect(result.outcome).toBe("stalled");
  expect(result.observation?.state).toBe("running");
  expect(result.diagnosticError).toContain("operationId");
});

test("real step changes renew only the inactivity bound, never the total deadline", async () => {
  const f = fake(Array.from({ length: 20 }, (_, n) => ({ operationId: "own-job", state: "running", progress: `step-${n}` })));
  const result = await waitForOperation({ ...spec, timeoutMs: 45, idleMs: 20 }, f.deps);
  expect(result.outcome).toBe("timeout");
  expect(f.counts().now).toBe(45);
  expect(result.observation?.state).toBe("running");
});
for (const state of ["failed", "cancelled"]) test(`terminal ${state} stops observation without starting another task`, async () => {
  const f = fake([{ operationId: "own-job", state }]);
  expect((await waitForOperation(spec, f.deps)).outcome).toBe(state);
  expect(f.counts().calls).toBe(1);
});

for (const logName of ["finish", "finish-after-approval"]) test(`CLI observes completed state without waiting for log text ${logName}`, () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-wait-completed-")), config = join(dir, "wait.json"), output = join(dir, "result.json"), probe = join(dir, "probe.ts");
  writeFileSync(probe, `console.log(JSON.stringify({operationId:"own-job",state:"completed",logName:${JSON.stringify(logName)},authorization:{state:"approved",resumedOperationId:"own-job"},action:{state:"unknown"}}));`);
  writeFileSync(config, JSON.stringify({ ...spec, probe: [process.execPath, probe], timeoutMs: 1500, idleMs: 1000, probeTimeoutMs: 500 }));
  const run = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-wait.ts"), "--spec", config, "--output", output], { timeout: 3000 });
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  const result = JSON.parse(readFileSync(output, "utf8"));
  expect(result.outcome).toBe("completed");
  expect(result.observation.action.state).toBe("unknown");
  expect(result.diagnosis.actionReceiptPresent).toBe(false);
});
