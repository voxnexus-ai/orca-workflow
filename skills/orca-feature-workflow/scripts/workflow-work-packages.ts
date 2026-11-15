import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

export type WorkPackage = { id: string; description: string; depends_on: string[]; owned_paths: string[]; validation: string[] };
export type WorkPackages = { version: 1; integration_owner: string; tasks: WorkPackage[] };

function fail(message: string): never { throw new Error(`work packages: ${message}`); }
function overlaps(a: string, b: string) {
  const left = a.replace(/\/$/, ""), right = b.replace(/\/$/, "");
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}
// A path owns itself and, as a directory, everything under it, written with or without the trailing /
// (Plans write "server" as often as "server/"), the same reading overlaps() uses.
export function ownsPath(owner: string, changed: string) {
  const dir = owner.replace(/\/$/, "");
  return changed === dir || changed.startsWith(`${dir}/`);
}

export function parseWorkPackages(plan: string, repo: string): WorkPackages | null {
  const matches = [...plan.matchAll(/```workflow-work-packages\s*\n([\s\S]*?)\n```/g)];
  if (matches.length === 0) return null;
  if (matches.length !== 1) fail("Plan must contain exactly one workflow-work-packages block");
  let data: any;
  try { data = JSON.parse(matches[0][1]); } catch { fail("block must be valid JSON"); }
  if (data?.version !== 1 || !Array.isArray(data.tasks) || data.tasks.length < 2 || data.tasks.length > 8) fail("parallel block needs 2..8 tasks and version 1");
  if (typeof data.integration_owner !== "string" || !data.integration_owner.trim()) fail("integration_owner is required");
  const ids = new Set<string>();
  const owners: Array<{ id: string; path: string }> = [];
  const root = realpathSync(repo);
  for (const task of data.tasks) {
    // An ID is only a name: it must be unique and safe in a file name, nothing more (TASK-01, TASK-C2-01 …).
    if (typeof task.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(task.id) || ids.has(task.id)) fail(`task IDs must be unique names of letters, digits, ".", "_" or "-": ${JSON.stringify(task.id)}`);
    ids.add(task.id);
    if (typeof task.description !== "string" || !task.description.trim()) fail(`${task.id} needs a description`);
    if (!Array.isArray(task.depends_on) || task.depends_on.some((id: unknown) => typeof id !== "string")) fail(`${task.id} has invalid dependencies`);
    if (!Array.isArray(task.owned_paths) || !task.owned_paths.length) fail(`${task.id} needs owned_paths`);
    if (!Array.isArray(task.validation) || !task.validation.length || task.validation.some((item: unknown) => typeof item !== "string" || !item.trim())) fail(`${task.id} needs validation evidence`);
    for (const name of task.owned_paths) {
      // Each rule is named, so the Plan author knows what to change.
      const unsafe = typeof name !== "string" || !name ? "must be a non-empty string"
        : isAbsolute(name) ? "must be repository-relative, not absolute"
        : name.includes("\\") ? "must use forward slashes, no backslashes"
        : name.includes("*") ? "must name a file or directory, no glob patterns (*)"
        : name.split("/").some(part => part === ".." || part === ".") ? 'must have no "." or ".." segments' : "";
      if (unsafe) fail(`${task.id} owned path ${JSON.stringify(name)} ${unsafe}`);
      const path = resolve(root, name);
      const canonical = relative(root, path) + (name.endsWith("/") ? "/" : "");
      if (!canonical || canonical === ".." || canonical.startsWith("../")) fail(`${task.id} owns a path outside the repository`);
      let ancestor = path;
      while (!existsSync(ancestor)) ancestor = resolve(ancestor, "..");
      const realAncestor = realpathSync(ancestor);
      const realRelative = relative(root, realAncestor);
      if (realRelative === ".." || realRelative.startsWith("../")) fail(`${task.id} owns a symlink outside the repository`);
      for (const prior of owners) if (prior.id !== task.id && overlaps(prior.path, canonical)) fail(`${task.id} overlaps ${prior.id} at ${name}`);
      owners.push({ id: task.id, path: canonical });
    }
  }
  const byId = new Map<string, WorkPackage>(data.tasks.map((task: WorkPackage) => [task.id, task]));
  for (const task of data.tasks) for (const dependency of task.depends_on) if (!byId.has(dependency) || dependency === task.id) fail(`${task.id} has an unknown or self dependency`);
  const visited = new Set<string>(), visiting = new Set<string>();
  function visit(id: string) {
    if (visiting.has(id)) fail("dependency cycle");
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of byId.get(id)!.depends_on) visit(dependency);
    visiting.delete(id); visited.add(id);
  }
  for (const id of ids) visit(id);
  return data as WorkPackages;
}
