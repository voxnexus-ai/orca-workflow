import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

function orca(args: string[]) {
  const p = spawnSync(process.env.ORCA_ADE_BIN || "orca-ide", [...args, "--json"], {
    encoding: "utf8", timeout: 30_000,
  });
  if (p.error || p.status !== 0) throw new Error(`Orca ${args.slice(0, 2).join(" ")} failed: ${p.error?.message || p.stderr.trim()}`);
  let data: any;
  try { data = JSON.parse(p.stdout); } catch { throw new Error(`Orca ${args.slice(0, 2).join(" ")} returned invalid JSON`); }
  if (!data.ok) throw new Error(`Orca ${args.slice(0, 2).join(" ")} rejected: ${JSON.stringify(data.error)}`);
  return data.result;
}

export function labelManagedWorktree(input: { worktree: string; parent: string; run: string; request: string }) {
  const childPath = resolve(input.worktree), parentPath = resolve(input.parent);
  if (childPath === parentPath) throw new Error("workflow worktree cannot be its own parent");
  const child = orca(["worktree", "show", "--worktree", `path:${childPath}`]).worktree;
  const parent = orca(["worktree", "show", "--worktree", `path:${parentPath}`]).worktree;
  if (resolve(child?.path ?? "") !== childPath || resolve(parent?.path ?? "") !== parentPath ||
      child.repoId !== parent.repoId || child.hostId !== parent.hostId || child.id === parent.id) {
    throw new Error("workflow parent and child must be distinct worktrees of the same repo and Orca host");
  }
  const summary = input.request.replace(/\s+/g, " ").trim().slice(0, 44);
  const displayName = `WF ${input.run} · ${summary}`;
  const comment = `Orca workflow Run ${input.run}; parent ${parent.id}; coordinator-managed`;
  orca(["worktree", "set", "--worktree", `path:${childPath}`, "--parent-worktree", `path:${parentPath}`,
    "--display-name", displayName, "--comment", comment]);
  const updated = orca(["worktree", "show", "--worktree", `path:${childPath}`]).worktree;
  if (updated?.parentWorktreeId !== parent.id || updated?.displayName !== displayName || updated?.comment !== comment) {
    throw new Error(`Orca did not persist workflow metadata for ${childPath}`);
  }
  return { worktree: child.id, parent: parent.id, displayName };
}

export function createManagedWorktree(input: { source: string; name: string; receipt: string }) {
  const sourcePath = resolve(input.source), receiptPath = resolve(input.receipt);
  if (!/^[a-z][a-z0-9-]{1,62}$/.test(input.name)) throw new Error("worktree name must be lowercase letters, digits or hyphens");
  mkdirSync(dirname(receiptPath), { recursive: true });
  const lock = `${receiptPath}.lock`;
  try { mkdirSync(lock); } catch { throw new Error(`worktree creation is already running or needs lock inspection: ${lock}`); }
  try {
  const parent = orca(["worktree", "show", "--worktree", `path:${sourcePath}`]).worktree;
  if (resolve(parent?.path ?? "") !== sourcePath || !parent.id || !parent.repoId || !parent.hostId) {
    throw new Error("source is not an Orca worktree with a repository and host");
  }
  if (existsSync(receiptPath)) {
    const prior = JSON.parse(readFileSync(receiptPath, "utf8"));
    if (prior.source !== sourcePath || prior.name !== input.name || prior.parent !== parent.id || prior.repo !== parent.repoId) {
      throw new Error("worktree receipt belongs to another source or name");
    }
    if (prior.status !== "created" || !prior.worktree) throw new Error(`worktree creation outcome unknown; inspect ${receiptPath} before retrying`);
    const child = orca(["worktree", "show", "--worktree", `path:${prior.worktree}`]).worktree;
    if (resolve(child?.path ?? "") !== prior.worktree || child.parentWorktreeId !== parent.id || child.repoId !== parent.repoId || child.hostId !== parent.hostId) {
      throw new Error("recorded worktree no longer matches its parent");
    }
    return prior;
  }
  const record = (data: object) => {
    const temp = `${receiptPath}.tmp`;
    writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    renameSync(temp, receiptPath);
  };
  const base = { source: sourcePath, name: input.name, parent: parent.id, repo: parent.repoId };
  record({ ...base, status: "creating" });
  const result = orca(["worktree", "create", "--repo", `id:${parent.repoId}`, "--name", input.name,
    "--parent-worktree", `path:${sourcePath}`]);
  const childPath = resolve(result.worktree?.path ?? result.path ?? "");
  if (!result.worktree?.path && !result.path) throw new Error(`worktree creation returned no path; inspect ${receiptPath}`);
  const child = orca(["worktree", "show", "--worktree", `path:${childPath}`]).worktree;
  if (resolve(child?.path ?? "") !== childPath || child.parentWorktreeId !== parent.id || child.repoId !== parent.repoId || child.hostId !== parent.hostId) {
    throw new Error(`created worktree does not match its parent; inspect ${receiptPath}`);
  }
  const done = { ...base, status: "created", worktree: childPath, worktree_id: child.id };
  record(done);
  return done;
  } finally { rmdirSync(lock); }
}

if (import.meta.main) {
  const args = process.argv.slice(2), option = (name: string) => {
    const at = args.indexOf(`--${name}`); return at < 0 ? undefined : args[at + 1];
  };
  try {
    if (args[0] !== "create" || !option("source") || !option("name") || !option("run-dir")) {
      throw new Error("usage: workflow-worktree.ts create --source ABS --name NAME --run-dir DIR");
    }
    console.log(JSON.stringify(createManagedWorktree({ source: option("source")!, name: option("name")!,
      receipt: resolve(option("run-dir")!, "worktree-create.json") })));
  } catch (error) { console.error(`workflow-worktree: ${(error as Error).message}`); process.exitCode = 1; }
}
