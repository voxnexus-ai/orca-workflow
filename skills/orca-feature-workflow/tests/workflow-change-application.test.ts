import { test, expect } from "bun:test";
import { existsSync, lstatSync, linkSync, symlinkSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beginChangeApplication, recoverChangeApplication } from "../scripts/workflow-change-application";

async function interrupted(committed = false) {
  const dir = mkdtempSync(join(tmpdir(), "change-recovery-"));
  const spec = join(dir, "spec.md"), plan = join(dir, "plan.md"), state = join(dir, "workflow-state.json");
  writeFileSync(spec, "old spec"); writeFileSync(plan, "old plan");
  const project = join(dir, "project"); mkdirSync(project);
  const controller = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  const initialized = Bun.spawnSync([process.execPath, controller, "init", "--run-dir", dir, "--repo", project, "--request", "检验变更写入崩溃恢复"]);
  expect(initialized.exitCode, initialized.stderr.toString()).toBe(0);
  const original = JSON.parse(readFileSync(state, "utf8"));
  original.artifacts = { spec: { path: spec }, plan: { path: plan } };
  writeFileSync(state, JSON.stringify(original));
  const modulePath = resolve(import.meta.dir, "../scripts/workflow-change-application.ts");
  const childFile = join(dir, "child.ts");
  writeFileSync(childFile, `import { beginChangeApplication } from ${JSON.stringify(modulePath)};
import { writeFileSync, readFileSync } from 'node:fs';
const id = beginChangeApplication(${JSON.stringify(dir)}, [{path:${JSON.stringify(spec)},body:Buffer.from('new spec')},{path:${JSON.stringify(plan)},body:Buffer.from('new plan')}]);
writeFileSync(${JSON.stringify(spec)},'new spec');
${committed ? `writeFileSync(${JSON.stringify(plan)},'new plan');writeFileSync(${JSON.stringify(state)},JSON.stringify({...JSON.parse(readFileSync(${JSON.stringify(state)},'utf8')),change_application_id:id}));` : ""}
writeFileSync(${JSON.stringify(join(dir,'ready'))},'ready');
setTimeout(()=>process.exit(0),240000);
`);
  const child = Bun.spawn([process.execPath, childFile], { stdout: "pipe", stderr: "pipe" });
  try {
    const deadline = Date.now() + 180_000;
    while (!existsSync(join(dir, "ready")) && child.exitCode === null && Date.now() < deadline) await Bun.sleep(20);
    expect(existsSync(join(dir, "ready")), child.exitCode !== null ? await new Response(child.stderr).text() : "child still running").toBe(true);
  } finally {
    child.kill("SIGKILL"); await child.exited;
  }
  return {dir,spec,plan,state};
}
test('a killed partial change rolls both files back before normal scope validation', async()=>{
  const f=await interrupted(); expect(readFileSync(f.spec,'utf8')).toBe('new spec');
  recoverChangeApplication(f.dir);
  expect(readFileSync(f.spec,'utf8')).toBe('old spec');expect(readFileSync(f.plan,'utf8')).toBe('old plan');
  expect(existsSync(join(f.dir,'change-application.json'))).toBe(false);
  recoverChangeApplication(f.dir);expect(readFileSync(f.spec,'utf8')).toBe('old spec');
});
test('unknown concurrent content stops recovery before either file is overwritten', async()=>{
  const f=await interrupted();writeFileSync(f.plan,'unrelated user edit');
  expect(()=>recoverChangeApplication(f.dir)).toThrow('file changed');
  expect(readFileSync(f.spec,'utf8')).toBe('new spec');expect(readFileSync(f.plan,'utf8')).toBe('unrelated user edit');
  expect(existsSync(join(f.dir,'change-application.json'))).toBe(true);
});
test('committed change clears the journal and retains both new files', async()=>{
  const f=await interrupted(true);recoverChangeApplication(f.dir);
  expect(readFileSync(f.spec,'utf8')).toBe('new spec');expect(readFileSync(f.plan,'utf8')).toBe('new plan');
  expect(existsSync(join(f.dir,'change-application.json'))).toBe(false);
});

test('public controller recovers an interrupted change before returning its state', async () => {
  const f = await interrupted();
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflowctl.ts"), "status", "--run-dir", f.dir, "--json"]);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(readFileSync(f.spec, "utf8")).toBe("old spec");
  expect(readFileSync(f.plan, "utf8")).toBe("old plan");
  expect(existsSync(join(f.dir, "change-application.json"))).toBe(false);
});

test("change rollback preserves an accepted symlink and its real target", () => {
  const dir = mkdtempSync(join(tmpdir(), "change-link-"));
  const target = join(dir, "real-spec.md"), spec = join(dir, "spec.md"), plan = join(dir, "plan.md");
  writeFileSync(target, "old spec"); symlinkSync(target, spec); writeFileSync(plan, "old plan");
  writeFileSync(join(dir, "workflow-state.json"), "{}");
  beginChangeApplication(dir, [{ path: spec, body: Buffer.from("new spec") }, { path: plan, body: Buffer.from("new plan") }]);
  writeFileSync(spec, "new spec"); recoverChangeApplication(dir, true);
  expect(lstatSync(spec).isSymbolicLink()).toBe(true);
  expect(readFileSync(target, "utf8")).toBe("old spec");
  expect(readFileSync(spec, "utf8")).toBe("old spec");
});

test("different accepted paths that point at the same file fail before writing a journal", () => {
  const dir = mkdtempSync(join(tmpdir(), "change-alias-"));
  const spec = join(dir, "spec.md"), plan = join(dir, "plan.md");
  writeFileSync(spec, "accepted text"); linkSync(spec, plan);
  writeFileSync(join(dir, "workflow-state.json"), "{}");
  expect(() => beginChangeApplication(dir, [{ path: spec, body: Buffer.from("new spec") }, { path: plan, body: Buffer.from("new plan") }])).toThrow("same file");
  expect(readFileSync(spec, "utf8")).toBe("accepted text");
  expect(existsSync(join(dir, "change-application.json"))).toBe(false);
});
