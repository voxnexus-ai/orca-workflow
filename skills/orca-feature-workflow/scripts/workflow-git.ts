import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
// Git helpers for syncing a workflow branch with the remote default branch.

// `git merge-tree --write-tree --name-only` prints the tree, then the conflicted paths, then a blank line.
export function conflictedFiles(lines: string[]) {
  const end = lines.indexOf("", 1);
  return [...new Set(lines.slice(1, end < 0 ? undefined : end).filter(Boolean))];
}

// Git's notes on the conflicts (after the blank line), e.g. which version of a file deleted on one
// side was left in the tree, or where a file was moved when the other side made a directory there.
export function conflictNotes(lines: string[]) {
  const start = lines.indexOf("", 1);
  return start < 0 ? [] : lines.slice(start + 1).filter(line => line.startsWith("CONFLICT"));
}

// The remote default branch as origin/<name>: the local origin/HEAD, else what the remote says, else main.
// (rev-parse --abbrev-ref origin/HEAD prints "origin/HEAD" even when it fails, so it is not used.)
export function remoteDefault(wt: string) {
  const local = Bun.spawnSync(["git", "-C", wt, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], { stdout: "pipe", stderr: "pipe" });
  const ref = local.stdout.toString().trim();
  if (local.exitCode === 0 && ref.startsWith("refs/remotes/origin/")) return ref.replace(/^refs\/remotes\//, "");
  const remote = Bun.spawnSync(["git", "-C", wt, "ls-remote", "--symref", "origin", "HEAD"], { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  const name = remote.exitCode === 0 ? remote.stdout.toString().match(/^ref: refs\/heads\/(\S+)\s+HEAD/m)?.[1] : undefined;
  return `origin/${name ?? "main"}`;
}

// What a merge commit changed beyond merging its two parents: recompute the merge and compare trees.
// A clean merge must match exactly; where the merge conflicts, only the conflicted files may differ
// (that is the resolution). Anything else was added by whoever made the commit.
export function changesBeyondMerge(wt: string, commit: string) {
  // Paths unquoted, so non-ASCII names compare and read as they are.
  const git = (...argv: string[]) => Bun.spawnSync(["git", "-C", wt, "-c", "core.quotePath=false", ...argv], { stdout: "pipe", stderr: "pipe" });
  const parents = git("rev-list", "--parents", "-n", "1", commit).stdout.toString().trim().split(" ").slice(1);
  if (parents.length !== 2) return { parents, extra: ["(not a two-parent merge)"] };
  const merged = git("merge-tree", "--write-tree", "--name-only", parents[0], parents[1]);
  if (merged.exitCode !== 0 && merged.exitCode !== 1) return { parents, extra: ["(the merge could not be recomputed)"] };
  const lines = merged.stdout.toString().trim().split("\n");
  const conflicts = merged.exitCode === 1 ? conflictedFiles(lines) : [];
  // No rename detection (a rename onto a conflicted path would hide the deleted source) and no
  // ignored submodules (their pointer changes count like any other change).
  const changed = git("diff", "--name-only", "--no-renames", "--ignore-submodules=none", lines[0], `${commit}^{tree}`).stdout.toString().trim().split("\n").filter(Boolean);
  return { parents, conflicts, extra: changed.filter(path => !conflicts.includes(path)) };
}


// The commit a change is reviewed against: where the branch meets the remote default branch, so the review
// covers everything the PR will hold, committed or not. Without a remote, the branch's HEAD.
export function reviewBase(wt: string) {
  const git = (...argv: string[]) => Bun.spawnSync(["git", "-C", wt, ...argv], { stdout: "pipe", stderr: "pipe" });
  if (git("remote", "get-url", "origin").exitCode !== 0) return git("rev-parse", "HEAD").stdout.toString().trim();
  // With a remote, its default branch must be at hand: falling back to HEAD would leave committed work unreviewed.
  const target = remoteDefault(wt);
  const base = git("merge-base", "HEAD", target);
  if (base.exitCode !== 0) throw new Error(`no review base: cannot find where HEAD meets ${target} (fetch it: git fetch origin)`);
  return base.stdout.toString().trim();
}

// The whole content of the worktree (HEAD plus every uncommitted change, new files included, ignored
// files not) as a Git tree, written through a private index so the real one is untouched.
export function worktreeTree(wt: string, _scratch?: string) {
  // The private index lives outside the worktree, so it is never part of the tree it describes.
  const index = `${mkdtempSync(resolve(tmpdir(), "worktree-tree-"))}/index`;
  const git = (...argv: string[]) => {
    const r = Bun.spawnSync(["git", "-C", wt, ...argv], { stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_INDEX_FILE: index } });
    if (r.exitCode !== 0) throw new Error(`git ${argv[0]} failed: ${r.stderr.toString().trim().slice(0, 300)}`);
    return r.stdout.toString().trim();
  };
  try {
    const flags = Bun.spawnSync(["git", "-C", wt, "ls-files", "-v", "-z"], { stdout: "pipe" }).stdout.toString().split("\0").filter(Boolean);
    // Started from a copy of the real index, git already knows which files are unchanged and reads only the rest.
    // The copy is used only when no entry is marked to be left alone, assumed unchanged or unmerged. Where the real
    // index holds something the files cannot show, the tree follows the index, as git add -A from it would: an ignored
    // file is in the tree once force-added and out of it once removed from the index, and a mode staged by hand where
    // file modes are not tracked (core.fileMode false) counts, whether or not either is committed yet.
    const real = realIndex(wt);
    if (real && flags.every(line => line.startsWith("H "))) {
      try {
        const kept = statSync(real);   // read before the copy: a newer index's time is never put on older content
        copyFileSync(real, index);
        utimesSync(index, kept.atime, kept.mtime);
        git("add", "-A");
        return git("write-tree");
      } catch { rmSync(index, { force: true }); }
    }
    git("read-tree", "HEAD");
    git("add", "-A");
    // Files git is told to leave alone in the worktree (skip-worktree) keep their committed version, as git add does.
    const skipped = flags.filter(line => line.startsWith("S ")).map(line => line.slice(2));
    if (skipped.length) git("reset", "-q", "HEAD", "--", ...skipped.map(path => `:(literal)${path}`));
    return git("write-tree");
  } finally { rmSync(resolve(index, ".."), { recursive: true, force: true }); }
}
// The index file of a worktree whose root is wt (a linked worktree keeps it under the main repository), if it has one.
function realIndex(wt: string) {
  try {
    const dot = resolve(wt, ".git"), linked = lstatSync(dot).isFile() ? readFileSync(dot, "utf8").match(/^gitdir: (.+)$/m)?.[1] : undefined;
    const index = resolve(linked ? resolve(wt, linked.trim()) : dot, "index");
    return existsSync(index) ? index : undefined;
  } catch { return undefined; }
}

// Paths whose content differs between two trees (no rename detection, submodules included).
// Two versions named by their object ids always differ in the same paths, so that answer is read from git once per process.
const pathsBetween = new Map<string, string[]>();
export function changedPaths(wt: string, from: string, to: string) {
  const fixed = [from, to].every(version => /^[0-9a-f]{40,64}$/.test(version)), key = `${wt}\0${from}\0${to}`;
  if (fixed && pathsBetween.has(key)) return [...pathsBetween.get(key)!];
  const r = Bun.spawnSync(["git", "-C", wt, "-c", "core.quotePath=false", "diff", "--name-only", "-z", "--no-renames", "--ignore-submodules=none", from, to], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git diff failed: ${r.stderr.toString().trim().slice(0, 300)}`);
  const paths = r.stdout.toString().split("\0").filter(Boolean);
  if (fixed) { if (pathsBetween.size >= 5000) pathsBetween.clear(); pathsBetween.set(key, paths); }
  return [...paths];
}

// The entire root docs/ directory belongs to PM/DR, regardless of file format or contents.
// Outside it, only ordinary root document formats are exempt; other paths remain input for agent judgment.
export function documentPath(path: string, _content?: () => Buffer | undefined) {
  if (path.startsWith("docs/")) return true;
  if (/(?:^|\/)(?:SKILL|CLAUDE|AGENTS|GEMINI)\.md$/i.test(path) || /^\.(?:claude|github|codex)\//.test(path) || /(?:^|\/)\.claude\//.test(path)) return false;
  return /^[^/]+\.(?:md|markdown|rst|adoc)$/i.test(path); // not .txt: requirements.txt may be an input
}

// Code paths (documents aside) that differ between two trees; content reads a path's bytes in the "to" tree.
export function codeChanges(wt: string, from: string, to: string, content: (path: string) => Buffer | undefined) {
  return changedPaths(wt, from, to).filter(path => !documentPath(path, () => content(path)));
}

// A tree checked before the latest main was merged in, carried onto it: every file main changed since base that the
// tree still has as base had it (this work never touched it) takes main's version. Main's own code passed its own
// review, so a check comparing with the carried tree sees only this work's changes and how they were merged.
export function carryOntoMain(wt: string, tree: string, base: string, main: string) {
  const paths = changedPaths(wt, base, main);
  if (!paths.length) return tree;
  const entries = (of: string) => {
    const found = new Map<string, string>();
    for (let i = 0; i < paths.length; i += 500) {
      const r = Bun.spawnSync(["git", "-C", wt, "--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", of, "--", ...paths.slice(i, i + 500)], { stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(`git ls-tree failed: ${r.stderr.toString().trim().slice(0, 300)}`);
      for (const line of r.stdout.toString().split("\0").filter(Boolean)) { const tab = line.indexOf("\t"); const [mode, , oid] = line.slice(0, tab).split(" "); found.set(line.slice(tab + 1), `${mode} ${oid}`); }
    }
    return found;
  };
  const inTree = entries(tree), inBase = entries(base), inMain = entries(main);
  const lines = paths.filter(path => inTree.get(path) === inBase.get(path))
    .map(path => `${inMain.get(path) ?? "0 0000000000000000000000000000000000000000"}\t${path}`);
  if (!lines.length) return tree;
  const index = `${mkdtempSync(resolve(tmpdir(), "carry-tree-"))}/index`;
  const git = (argv: string[], input?: string) => {
    const r = Bun.spawnSync(["git", "-C", wt, ...argv], { stdin: input === undefined ? undefined : Buffer.from(input), stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_INDEX_FILE: index } });
    if (r.exitCode !== 0) throw new Error(`git ${argv[0]} failed: ${r.stderr.toString().trim().slice(0, 300)}`);
    return r.stdout.toString().trim();
  };
  try {
    git(["read-tree", tree]);
    git(["update-index", "-z", "--index-info"], lines.join("\0") + "\0");
    return git(["write-tree"]);
  } finally { rmSync(resolve(index, ".."), { recursive: true, force: true }); }
}

// Facts about single files, for the checks that compare what was reviewed, what ships and what the worktree holds.
// A check looks at many files in a few versions, so they are asked of git together rather than one process per
// file and question; each batched answer must equal what asking about the file alone gives (workflow-git.test.ts).
export const fixedVersion = (version?: string): version is string => !!version && /^[0-9a-f]{40,64}$/.test(version);
const literal = (path: string) => `:(literal)${path}`;
const inChunks = (paths: string[], each: (some: string[]) => void) => { for (let i = 0; i < paths.length; i += 500) each(paths.slice(i, i + 500)); };
type TreeEntry = { mode: string; type: string; oid: string };
// A version named by its object id never changes, so its entries are read from git once per process.
const treeEntries = new Map<string, TreeEntry | undefined>();
const keep = <T>(cache: Map<string, T>, key: string, value: T) => { if (cache.size >= 20_000) cache.clear(); cache.set(key, value); };
const entryOf = (line: string): [string, TreeEntry] => {
  const tab = line.indexOf("\t"), [mode, type, oid] = line.slice(0, tab).split(" ");
  return [line.slice(tab + 1), { mode, type, oid }];
};
// A path's entry in a tree, read as git stores it (a file, a symlink, a directory or a submodule), or undefined when absent.
export function treeEntry(wt: string, tree: string, path: string) {
  const fixed = fixedVersion(tree), key = `${wt}\0${tree}\0${path}`;
  if (fixed && treeEntries.has(key)) return treeEntries.get(key);
  // The path as it is, never as a pathspec with magic (a name starting with a colon).
  const read = Bun.spawnSync(["git", "-C", wt, "--literal-pathspecs", "ls-tree", "-z", tree, "--", path], { stdout: "pipe", stderr: "pipe" });
  const line = read.stdout.toString().split("\0").find(item => item.endsWith(`\t${path}`));
  const entry = line ? entryOf(line)[1] : undefined;
  // Only an answer git gave is kept: a failed read (the object not fetched yet) is asked again.
  if (fixed && read.exitCode === 0) keep(treeEntries, key, entry);
  return entry;
}
// The entries of many paths in the same few versions, one call per version (-t: a directory asked about together
// with a file under it is listed too, as it is when asked about alone).
export function readTreeEntries(wt: string, trees: Array<string | undefined>, paths: string[]) {
  for (const tree of new Set(trees.filter(fixedVersion))) {
    inChunks(paths.filter(path => !treeEntries.has(`${wt}\0${tree}\0${path}`)), some => {
      const read = Bun.spawnSync(["git", "-C", wt, "--literal-pathspecs", "ls-tree", "-t", "-z", tree, "--", ...some], { stdout: "pipe", stderr: "pipe" });
      if (read.exitCode !== 0) return;
      const found = new Map(read.stdout.toString().split("\0").filter(Boolean).map(entryOf));
      for (const path of some) keep(treeEntries, `${wt}\0${tree}\0${path}`, found.get(path));
    });
  }
}
// What the worktree holds right now is asked of git once for all the files of one check, and only while that check
// reads (nothing in it writes to the worktree); afterwards it is asked afresh.
let worktreeFacts: { wt: string; paths: string[]; tracked?: string[]; dirty?: string[]; oids?: Map<string, string | undefined | null>; kept: Map<string, unknown> } | undefined;
export function withWorktreeFacts<T>(wt: string, paths: string[], read: () => T): T {
  if (worktreeFacts) return read();
  worktreeFacts = { wt, paths, kept: new Map() };
  try { return read(); } finally { worktreeFacts = undefined; }
}
// Another answer worth asking only once for the files of one check; outside a check it is asked each time.
export function duringCheck<T>(wt: string, name: string, ask: () => T): T {
  if (worktreeFacts?.wt !== wt) return ask();
  if (!worktreeFacts.kept.has(name)) worktreeFacts.kept.set(name, ask());
  return worktreeFacts.kept.get(name) as T;
}
const factsFor = (wt: string, path: string) => worktreeFacts?.wt === wt && worktreeFacts.paths.includes(path) ? worktreeFacts : undefined;
const listed = (found: string[], path: string) => found.some(item => item === path || item.startsWith(`${path}/`));
// Git's answer as it gave it, NUL-separated: status lines begin with a space, which trimming would lose.
function gitItems(wt: string, ...argv: string[]) {
  const r = Bun.spawnSync(["git", "-C", wt, ...argv], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${argv[0]} exited ${r.exitCode}: ${r.stderr.toString().trim().slice(0, 300)}`);
  return r.stdout.toString().split("\0");
}
// Where a worker keeps files nobody commits: a directory in the worktree that the repository's local exclude file
// (shared by its worktrees, never committed) keeps out of Git, so it is no code change and goes with the worktree;
// and ~/.cache/<repository name> for a file that must outlive the worktree (the only place outside Git).
export function scratchPlaces(wt: string): { scratch?: string; cache: string } {
  const git = Bun.spawnSync(["git", "-C", wt, "rev-parse", "--path-format=absolute", "--git-common-dir", "--git-path", "info/exclude"], { stdout: "pipe", stderr: "pipe" });
  if (git.exitCode !== 0) return { cache: resolve(homedir(), ".cache", basename(resolve(wt))) };
  const [common, exclude] = git.stdout.toString().trim().split("\n");
  const pattern = `/${SCRATCH_DIR}/`;
  const lines = existsSync(exclude) ? readFileSync(exclude, "utf8").split("\n") : [];
  if (!lines.includes(pattern)) {
    mkdirSync(dirname(exclude), { recursive: true });
    appendFileSync(exclude, `${lines.length && lines.at(-1) !== "" ? "\n" : ""}${pattern}\n`);
  }
  return { scratch: resolve(wt, SCRATCH_DIR), cache: resolve(homedir(), ".cache", basename(dirname(common))) };
}
const SCRATCH_DIR = ".orca-tmp";
// Whether git tracks the path (a file, or a directory with tracked files under it).
export function trackedByGit(wt: string, path: string) {
  const facts = factsFor(wt, path);
  if (!facts) return gitItems(wt, "ls-files", "-z", "--", literal(path)).some(Boolean);
  if (!facts.tracked) {
    facts.tracked = [];
    inChunks(facts.paths, some => facts.tracked!.push(...gitItems(wt, "ls-files", "-z", "--", ...some.map(literal)).filter(Boolean)));
  }
  return listed(facts.tracked, path);
}
// Whether a tracked path has uncommitted edits in the worktree or the index.
export function uncommittedEdits(wt: string, path: string) {
  const facts = factsFor(wt, path);
  if (!facts) return gitItems(wt, "status", "--porcelain", "-z", "--untracked-files=no", "--", literal(path)).some(Boolean);
  if (!facts.dirty) {
    facts.dirty = [];
    inChunks(facts.paths, some => {
      const items = gitItems(wt, "status", "--porcelain", "-z", "--untracked-files=no", "--", ...some.map(literal));
      // A renamed or copied entry is followed by the path it came from; both count.
      for (let i = 0; i < items.length; i++) {
        if (items[i].length < 4) continue;
        facts.dirty!.push(items[i].slice(3));
        if (/[RC]/.test(items[i].slice(0, 2)) && items[i + 1] !== undefined) facts.dirty!.push(items[++i]);
      }
    });
  }
  return listed(facts.dirty, path);
}
// The worktree's object id for a path, as git would store it; undefined when absent, null when it cannot be told
// (a directory, a submodule's checkout).
export function worktreeOid(wt: string, path: string): string | undefined | null {
  const facts = factsFor(wt, path);
  if (!facts) return worktreeOidOf(wt, path);
  if (!facts.oids) {
    facts.oids = new Map();
    // git reads --stdin-paths one per line, unquoting a line that starts with a quote and dropping a final carriage
    // return: such names (and any with a line break) are asked about alone.
    const together = facts.paths.filter(item => {
      if (/[\n]|^"|\r$/.test(item)) return false;
      try { const stat = lstatSync(resolve(wt, item)); return stat.isFile() && !stat.isSymbolicLink(); } catch { return false; }
    });
    inChunks(together, some => {
      const r = Bun.spawnSync(["git", "-C", wt, "hash-object", "--stdin-paths"], { stdin: Buffer.from(some.join("\n") + "\n"), stdout: "pipe", stderr: "pipe" });
      const oids = r.stdout.toString().split("\n").filter(Boolean);
      // Anything git could not hash in one go is asked file by file below.
      if (r.exitCode === 0 && oids.length === some.length) some.forEach((item, index) => facts.oids!.set(item, oids[index]));
    });
  }
  if (!facts.oids.has(path)) facts.oids.set(path, worktreeOidOf(wt, path));
  return facts.oids.get(path);
}
function worktreeOidOf(wt: string, path: string): string | undefined | null {
  const file = resolve(wt, path);
  let stat;
  try { stat = lstatSync(file); } catch { return undefined; }
  if (stat.isSymbolicLink()) return Bun.spawnSync(["git", "-C", wt, "hash-object", "--stdin"], { stdin: Buffer.from(readlinkSync(file)), stdout: "pipe" }).stdout.toString().trim();
  if (!stat.isFile()) return null;
  const r = Bun.spawnSync(["git", "-C", wt, "hash-object", `--path=${path}`, "--", file], { stdout: "pipe", stderr: "pipe" });
  return r.exitCode === 0 ? r.stdout.toString().trim() : null;
}
