import { expect, test } from "bun:test";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownsPath, parseWorkPackages } from "../scripts/workflow-work-packages";

function block(tasks: unknown) {
  return `# Plan\n\n\`\`\`workflow-work-packages\n${JSON.stringify({ version: 1, integration_owner: "coordinator", tasks })}\n\`\`\`\n`;
}
const a = { id: "TASK-01", description: "API check", depends_on: [], owned_paths: ["app/api/admin.py"], validation: ["pytest tests/test_api.py"] };
const b = { id: "TASK-02", description: "UI check", depends_on: [], owned_paths: ["app/ui/routes.py"], validation: ["pytest tests/test_ui.py"] };

test("parallel Plan parses two independent disjoint work packages", () => {
  const repo = mkdtempSync(join(tmpdir(), "workflow-packages-"));
  expect(parseWorkPackages("# Plan\nSingle implementation owner.", repo)).toBeNull();
  const parsed = parseWorkPackages(block([a, b]), repo)!;
  expect(parsed.tasks.map(task => task.id)).toEqual(["TASK-01", "TASK-02"]);
  expect(parsed.integration_owner).toBe("coordinator");
});

test("parallel Plan rejects overlapping ownership, cycles, and symlink escapes", () => {
  const repo = mkdtempSync(join(tmpdir(), "workflow-packages-invalid-"));
  expect(() => parseWorkPackages(block([a, { ...b, owned_paths: ["app/api"] }]), repo)).toThrow("overlaps");
  expect(() => parseWorkPackages(block([{ ...a, depends_on: ["TASK-02"] }, { ...b, depends_on: ["TASK-01"] }]), repo)).toThrow("cycle");
  symlinkSync(tmpdir(), join(repo, "outside"));
  expect(() => parseWorkPackages(block([{ ...a, owned_paths: ["outside/file.py"] }, b]), repo)).toThrow("symlink outside");
});

test("file ownership is exact while a trailing slash owns descendants", () => {
  const repo = mkdtempSync(join(tmpdir(), "workflow-packages-directory-"));
  const parsed = parseWorkPackages(block([{ ...a, owned_paths: ["app/api/"] }, b]), repo)!;
  expect(parsed.tasks[0].owned_paths).toEqual(["app/api/"]);
  expect(ownsPath("app/api/", "app/api/admin.py")).toBe(true);
  expect(ownsPath("app/api/admin.py", "app/api/admin.py.bak")).toBe(false);
  // A directory written without the trailing / owns what is under it, and nothing beside it.
  expect(ownsPath("server", "server/src/main.rs")).toBe(true);
  expect(ownsPath("server", "server-tools/x.rs")).toBe(false);
  expect(() => parseWorkPackages(block([{ ...a, owned_paths: ["app/api/"] }, { ...b, owned_paths: ["app/api/routes.py"] }]), repo)).toThrow("overlaps");
});

test("a work-package ID is only a name: unique and file-name safe, any pattern", () => {
  const repo = mkdtempSync(join(tmpdir(), "work-package-ids-"));
  const block = (ids: string[]) => "```workflow-work-packages\n" + JSON.stringify({ version: 1, integration_owner: "coordinator",
    tasks: ids.map((id, i) => ({ id, description: "d", depends_on: [], owned_paths: [`p${i}`], validation: ["v"] })) }) + "\n```\n";
  expect(parseWorkPackages(block(["TASK-C2-01", "TASK-C2-02"]), repo)?.tasks.map(task => task.id)).toEqual(["TASK-C2-01", "TASK-C2-02"]);
  expect(() => parseWorkPackages(block(["A", "A"]), repo)).toThrow("unique");
  expect(() => parseWorkPackages(block(["../x", "B"]), repo)).toThrow("unique names");
});

test("an unsafe owned path is refused with the rule it breaks", () => {
  const repo = mkdtempSync(join(tmpdir(), "work-package-paths-"));
  const owning = (path: unknown) => () => parseWorkPackages(block([{ ...a, owned_paths: [path] }, b]), repo);
  expect(owning("src/*.ts")).toThrow("no glob");
  expect(owning("./src")).toThrow('no "." or ".." segments');
  expect(owning("src/../x")).toThrow('no "." or ".." segments');
  expect(owning("src\\x")).toThrow("forward slashes");
  expect(owning("/abs/x")).toThrow("repository-relative");
  expect(owning("")).toThrow("non-empty string");
});
