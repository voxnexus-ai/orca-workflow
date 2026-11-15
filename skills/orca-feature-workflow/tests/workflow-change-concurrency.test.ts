import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const modulePath = resolve(import.meta.dir, "../scripts/workflow-change-application.ts");

test("only one live controller may own a change application journal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "change-race-"));
  const spec = join(dir, "spec.md"), plan = join(dir, "plan.md");
  writeFileSync(spec, Buffer.alloc(4 * 1024 * 1024, 65));
  writeFileSync(plan, Buffer.alloc(4 * 1024 * 1024, 66));
  writeFileSync(join(dir, "workflow-state.json"), "{}");
  const children: ReturnType<typeof Bun.spawn>[] = [];
  for (let i = 0; i < 2; i++) {
    const childFile = join(dir, `child${i}.ts`);
    writeFileSync(childFile, `import { beginChangeApplication } from ${JSON.stringify(modulePath)};
import { writeFileSync, existsSync, renameSync } from 'node:fs';
// The test polls for the result file and reads it at once: write then rename, so it is never seen half written.
const result = (value: unknown) => { writeFileSync(${JSON.stringify(join(dir, `result${i}.tmp`))}, JSON.stringify(value)); renameSync(${JSON.stringify(join(dir, `result${i}.tmp`))}, ${JSON.stringify(join(dir, `result${i}`))}); };
writeFileSync(${JSON.stringify(join(dir, `ready${i}`))}, 'ready');
while (!existsSync(${JSON.stringify(join(dir, "go"))})) Bun.sleepSync(1);
try {
  const id = beginChangeApplication(${JSON.stringify(dir)}, [
    {path:${JSON.stringify(spec)},body:Buffer.from('next spec')},
    {path:${JSON.stringify(plan)},body:Buffer.from('next plan')}
  ]);
  result({ok:true,id});
} catch (error) {
  result({ok:false,error:String(error)});
}
setTimeout(() => process.exit(0), 240000);
`);
    children.push(Bun.spawn([process.execPath, childFile], { stdout: "pipe", stderr: "pipe" }));
  }
  try {
    const readyDeadline = Date.now() + 180_000;
    while (![0, 1].every(n => existsSync(join(dir, `ready${n}`))) && Date.now() < readyDeadline) await Bun.sleep(20);
    expect([0, 1].every(n => existsSync(join(dir, `ready${n}`)))).toBe(true);
    writeFileSync(join(dir, "go"), "go");
    const resultDeadline = Date.now() + 180_000;
    while (![0, 1].every(n => existsSync(join(dir, `result${n}`))) && Date.now() < resultDeadline) await Bun.sleep(20);
    const results = [0, 1].map(n => JSON.parse(readFileSync(join(dir, `result${n}`), "utf8")));
    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, "change-application.json"), "utf8")).id).toBe(results.find(result => result.ok).id);
  } finally {
    for (const child of children) { child.kill("SIGKILL"); await child.exited; }
  }
});
