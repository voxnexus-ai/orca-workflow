import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { carryOntoMain, codeChanges, changedPaths, changesBeyondMerge, documentPath, remoteDefault, reviewBase, scratchPlaces, worktreeTree } from "../scripts/workflow-git";

const sh = (cwd: string, ...argv: string[]) => { const r = Bun.spawnSync(argv, { cwd }); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "workflow-git-")), wt = join(dir, "wt");
  sh(dir, "git", "init", "-q", "-b", "main", wt);
  sh(wt, "git", "config", "user.name", "T"); sh(wt, "git", "config", "user.email", "t@example.test");
  writeFileSync(join(wt, "a.txt"), "a1\n"); writeFileSync(join(wt, "b.txt"), "b1\n");
  sh(wt, "git", "add", "."); sh(wt, "git", "commit", "-qm", "base");
  sh(wt, "git", "checkout", "-qb", "feat"); writeFileSync(join(wt, "a.txt"), "a feature\n"); sh(wt, "git", "commit", "-qam", "feature");
  return { dir, wt };
}

test("a clean merge of main adds nothing; extra edits slipped into the merge commit are found", () => {
  const { wt } = repo();
  sh(wt, "git", "checkout", "-q", "main"); writeFileSync(join(wt, "b.txt"), "b main\n"); sh(wt, "git", "commit", "-qam", "main moves");
  sh(wt, "git", "checkout", "-q", "feat"); sh(wt, "git", "merge", "-q", "--no-edit", "main");
  expect(changesBeyondMerge(wt, "HEAD").extra).toEqual([]);
  // Amend the merge with an unrelated change.
  writeFileSync(join(wt, "evil.txt"), "not approved\n"); sh(wt, "git", "add", "evil.txt"); sh(wt, "git", "commit", "-q", "--amend", "--no-edit");
  expect(changesBeyondMerge(wt, "HEAD").extra).toEqual(["evil.txt"]);
});

test("a conflict resolution may change only the conflicted files", () => {
  const { wt } = repo();
  sh(wt, "git", "checkout", "-q", "main"); writeFileSync(join(wt, "a.txt"), "a main\n"); sh(wt, "git", "commit", "-qam", "main edits a");
  sh(wt, "git", "checkout", "-q", "feat");
  Bun.spawnSync(["git", "-C", wt, "merge", "--no-edit", "main"]);
  writeFileSync(join(wt, "a.txt"), "a feature and main\n"); sh(wt, "git", "add", "a.txt"); sh(wt, "git", "commit", "-q", "--no-edit");
  expect(changesBeyondMerge(wt, "HEAD")).toMatchObject({ conflicts: ["a.txt"], extra: [] });
  writeFileSync(join(wt, "b.txt"), "b changed while resolving\n"); sh(wt, "git", "add", "b.txt"); sh(wt, "git", "commit", "-q", "--amend", "--no-edit");
  expect(changesBeyondMerge(wt, "HEAD").extra).toEqual(["b.txt"]);
  expect(changesBeyondMerge(wt, "HEAD~1").extra).toEqual(["(not a two-parent merge)"]);
});

test("the remote default branch is found without a local origin/HEAD", () => {
  const { dir, wt } = repo();
  const clone = join(dir, "clone");
  sh(dir, "git", "clone", "-q", wt, clone);
  expect(remoteDefault(clone)).toBe("origin/feat"); // the cloned repository's HEAD branch
  sh(clone, "git", "remote", "set-head", "origin", "-d");
  expect(remoteDefault(clone)).toBe("origin/feat");
});

test("a rename onto a conflicted path cannot hide a deletion slipped into the resolution", () => {
  const { wt } = repo();
  writeFileSync(join(wt, "r.txt"), "r\n"); writeFileSync(join(wt, "secret.txt"), "secret\n");
  sh(wt, "git", "add", "."); sh(wt, "git", "commit", "-qm", "add r and secret");
  sh(wt, "git", "checkout", "-q", "-b", "main2", "HEAD"); sh(wt, "git", "mv", "r.txt", "b.txt.r"); sh(wt, "git", "commit", "-qm", "main renames r");
  sh(wt, "git", "checkout", "-q", "feat"); sh(wt, "git", "mv", "r.txt", "a.txt.r"); sh(wt, "git", "commit", "-qm", "feature renames r");
  Bun.spawnSync(["git", "-C", wt, "merge", "--no-edit", "main2"]);
  // Resolve by moving the unrelated secret.txt onto the conflicted r.txt path.
  Bun.spawnSync(["git", "-C", wt, "rm", "-q", "--cached", "r.txt"]);
  sh(wt, "git", "mv", "-f", "secret.txt", "r.txt"); sh(wt, "git", "add", "-A"); sh(wt, "git", "commit", "-q", "--no-edit");
  expect(changesBeyondMerge(wt, "HEAD").extra).toContain("secret.txt");
});

test("conflicted paths with non-ASCII names come back readable", () => {
  const { wt } = repo();
  writeFileSync(join(wt, "文件.txt"), "base\n"); sh(wt, "git", "add", "."); sh(wt, "git", "commit", "-qm", "cn");
  sh(wt, "git", "checkout", "-q", "-b", "main3", "HEAD"); writeFileSync(join(wt, "文件.txt"), "main\n"); sh(wt, "git", "commit", "-qam", "m");
  sh(wt, "git", "checkout", "-q", "feat"); writeFileSync(join(wt, "文件.txt"), "feature\n"); sh(wt, "git", "commit", "-qam", "f");
  Bun.spawnSync(["git", "-C", wt, "merge", "--no-edit", "main3"]);
  writeFileSync(join(wt, "文件.txt"), "both\n"); sh(wt, "git", "add", "-A"); sh(wt, "git", "commit", "-q", "--no-edit");
  expect(changesBeyondMerge(wt, "HEAD")).toMatchObject({ conflicts: ["文件.txt"], extra: [] });
});

test("with a remote whose default branch is not at hand there is no review base, rather than a quiet fallback to HEAD", () => {
  const { wt } = repo();
  sh(wt, "git", "remote", "add", "origin", join(wt, "missing-remote.git"));
  expect(() => reviewBase(wt)).toThrow("no review base");
  sh(wt, "git", "remote", "remove", "origin");
  expect(reviewBase(wt)).toBe(sh(wt, "git", "rev-parse", "HEAD"));
});

test("the entire root docs directory is exempt, with no extension or instruction exceptions", () => {
  for (const path of ["docs/design.html", "docs/iterations/spec.md", "README.md", "CHANGELOG.md", "docs/gen.py", "docs/assets/x.svg", "docs/assets/custom.js", "docs/assets/x.bin", "docs/deep/AGENTS.md", "docs/.claude/run.sh"]) expect(documentPath(path)).toBe(true);
  // A Markdown file elsewhere may be a prompt template or a file the program reads; agent instructions are code.
  for (const path of ["templates/plan.md", "server/prompts/system.md", "scripts/uigen/README.md", "AGENTS.md", "server/CLAUDE.md", "docs-like/gen.py", "server/docs/gen.py"]) expect(documentPath(path)).toBe(false);
});

test("changed paths keep names git would quote", () => {
  const { wt } = repo();
  const before = sh(wt, "git", "rev-parse", "HEAD");
  writeFileSync(join(wt, 'q"t\\x.txt'), "x\n"); sh(wt, "git", "add", "-A"); sh(wt, "git", "commit", "-qm", "odd name");
  expect(changedPaths(wt, before, "HEAD")).toEqual(['q"t\\x.txt']);
});

test("a checked tree carried onto main takes main's version of what this work never touched, and keeps what it changed", () => {
  const repo = mkdtempSync(join(tmpdir(), "workflow-git-carry-"));
  const git = (...args: string[]) => { const r = Bun.spawnSync(["git", "-C", repo, ...args]); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
  git("init", "-q"); git("config", "user.name", "T"); git("config", "user.email", "t@example.test");
  for (const name of ["ours.ts", "theirs.ts", "both.ts", "gone.ts"]) writeFileSync(join(repo, name), `${name} v1\n`);
  git("add", "."); git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  // Main: changes theirs.ts and both.ts, adds new.ts, deletes gone.ts.
  git("checkout", "-qb", "main-line");
  writeFileSync(join(repo, "theirs.ts"), "theirs v2\n"); writeFileSync(join(repo, "both.ts"), "both main\n"); writeFileSync(join(repo, "new.ts"), "new\n");
  git("rm", "-q", "gone.ts"); git("add", "."); git("commit", "-qm", "main");
  const main = git("rev-parse", "HEAD");
  // What the review passed: this work changed ours.ts and both.ts.
  git("checkout", "-q", base);
  writeFileSync(join(repo, "ours.ts"), "ours v2\n"); writeFileSync(join(repo, "both.ts"), "both ours\n");
  git("add", "."); const reviewed = git("write-tree");
  const carried = carryOntoMain(repo, reviewed, base, main);
  const show = (path: string) => Bun.spawnSync(["git", "-C", repo, "show", `${carried}:${path}`]).stdout.toString();
  expect(show("ours.ts")).toBe("ours v2\n");
  expect(show("theirs.ts")).toBe("theirs v2\n");
  expect(show("new.ts")).toBe("new\n");
  expect(show("both.ts")).toBe("both ours\n"); // changed on both sides: compared as this work's, so it is checked again
  expect(changedPaths(repo, carried, main).sort()).toEqual(["both.ts", "ours.ts"]);
  expect(Bun.spawnSync(["git", "-C", repo, "cat-file", "-e", `${carried}:gone.ts`]).exitCode).not.toBe(0);
});

// Each batched answer about a file must be exactly what asking about that file alone gives.
test("facts about many files asked of git together equal those asked one file at a time", async () => {
  const { readTreeEntries, treeEntry, trackedByGit, uncommittedEdits, withWorktreeFacts, worktreeOid } = await import("../scripts/workflow-git");
  const { mkdirSync, symlinkSync, renameSync, rmSync: remove, writeFileSync: write, mkdtempSync: tempDir } = await import("node:fs");
  const { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const make = () => {
    const repo = tempDir(join(tmpdir(), "workflow-git-batch-"));
    const git = (...args: string[]) => { const r = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", ...args]); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
    git("init", "-q");
    for (const dir of ["a", "ab", "f2d-later", "d2f"]) mkdirSync(join(repo, dir), { recursive: true });
    const files: Record<string, string> = { "plain.txt": "1\n", "with space.txt": "2\n", "中文.txt": "3\n", "-dash.txt": "4\n", "star*.txt": "5\n", "[b].txt": "6\n",
      "a/b.txt": "7\n", "ab/c.txt": "8\n", "q": "9\n", "\"q\"": "10\n", "cr\r": "11\n", "cr": "12\n", "line\nbreak": "13\n", "f2d": "14\n", "d2f/inner": "15\n", "gone.txt": "16\n", "old-name.txt": "a long enough line to be found as a rename\n".repeat(5), "staged.txt": "17\n", ":colon": "18\n", ":(top)magic": "19\n" };
    for (const [name, body] of Object.entries(files)) write(join(repo, name), body);
    symlinkSync("plain.txt", join(repo, "link"));
    git("add", "-A"); git("commit", "-qm", "first");
    const first = git("rev-parse", "HEAD^{tree}");
    // A file becomes a directory and a directory a file; others are edited, deleted, renamed, staged or new.
    remove(join(repo, "f2d")); mkdirSync(join(repo, "f2d")); write(join(repo, "f2d", "inner"), "now a directory\n");
    remove(join(repo, "d2f"), { recursive: true }); write(join(repo, "d2f"), "now a file\n");
    git("add", "-A"); git("commit", "-qm", "second");
    const second = git("rev-parse", "HEAD^{tree}");
    write(join(repo, "plain.txt"), "edited\n"); write(join(repo, "with space.txt"), "edited too\n"); remove(join(repo, "gone.txt"));
    renameSync(join(repo, "old-name.txt"), join(repo, "new-name.txt")); git("add", "old-name.txt", "new-name.txt");
    write(join(repo, "staged.txt"), "staged\n"); git("add", "staged.txt"); write(join(repo, "untracked.txt"), "new\n");
    return { repo, first, second };
  };
  const paths = ["plain.txt", "with space.txt", "中文.txt", "-dash.txt", "star*.txt", "[b].txt", "a", "a/b.txt", "ab", "ab/c.txt", "q", "\"q\"", "cr\r", "cr", "line\nbreak",
    "f2d", "f2d/inner", "d2f", "d2f/inner", "gone.txt", "old-name.txt", "new-name.txt", "staged.txt", "untracked.txt", "link", "absent.txt", ":colon", ":(top)magic",
    ...Array.from({ length: 600 }, (_, index) => `never-there-${index}.txt`)]; // more than one batch
  // One by one, in a repository nothing was read from together before.
  const alone = make();
  // The padding paths are all the same case as "absent.txt"; that one is asked alone, the rest take its answer.
  const padded = (path: string) => path.startsWith("never-there-");
  const one = paths.filter(path => !padded(path)).map(path => [path, treeEntry(alone.repo, alone.first, path), treeEntry(alone.repo, alone.second, path), trackedByGit(alone.repo, path), uncommittedEdits(alone.repo, path), worktreeOid(alone.repo, path)]);
  const batched = make();
  expect([batched.first, batched.second]).toEqual([alone.first, alone.second]);
  readTreeEntries(batched.repo, [batched.first, batched.second, undefined, "HEAD"], paths);
  const together = withWorktreeFacts(batched.repo, paths, () =>
    paths.map(path => [path, treeEntry(batched.repo, batched.first, path), treeEntry(batched.repo, batched.second, path), trackedByGit(batched.repo, path), uncommittedEdits(batched.repo, path), worktreeOid(batched.repo, path)]));
  const absent = one.find(item => item[0] === "absent.txt")!;
  expect(together).toEqual([...one, ...paths.filter(padded).map(path => [path, ...absent.slice(1)])]);
  // The facts include each kind the cases are meant to reach.
  const fact = (path: string) => one.find(item => item[0] === path)!;
  expect(fact("f2d")[1]).toMatchObject({ type: "blob" }); expect(fact("f2d")[2]).toMatchObject({ type: "tree" });
  expect(fact("link")[1]).toMatchObject({ mode: "120000" }); expect(fact(":colon")[1]).toMatchObject({ type: "blob" }); expect(fact(":(top)magic")[2]).toMatchObject({ type: "blob" });
  expect(fact("\"q\"")[5]).not.toBe(fact("q")[5]); expect(fact("cr\r")[5]).not.toBe(fact("cr")[5]);
  expect([fact("plain.txt")[4], fact("中文.txt")[4], fact("untracked.txt")[3], fact("gone.txt")[5], fact("a")[5]]).toEqual([true, false, false, undefined, null]);
}, 120_000);

// The worktree's version read through a copy of the real index must be the one a fresh index started at HEAD gives.
test("the worktree version is the same whether git starts from the real index or from HEAD", async () => {
  const { worktreeTree } = await import("../scripts/workflow-git");
  const fs = await import("node:fs"), { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const repo = fs.mkdtempSync(join(tmpdir(), "workflow-git-tree-"));
  const gitIn = (dir: string, env: Record<string, string>, ...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=T", "-c", "user.email=t@example.test", ...args], { env: { ...process.env, ...env } });
    expect(r.exitCode, `${args.join(" ")}: ${r.stderr.toString()}`).toBe(0); return r.stdout.toString().trim();
  };
  const git = (...args: string[]) => gitIn(repo, {}, ...args);
  const fromHead = (dir: string) => {
    const index = join(fs.mkdtempSync(join(tmpdir(), "workflow-git-ref-")), "index"), env = { GIT_INDEX_FILE: index };
    gitIn(dir, env, "read-tree", "HEAD"); gitIn(dir, env, "add", "-A");
    const skipped = Bun.spawnSync(["git", "-C", dir, "ls-files", "-v", "-z"]).stdout.toString().split("\0").filter(line => line.startsWith("S ")).map(line => line.slice(2));
    if (skipped.length) gitIn(dir, env, "reset", "-q", "HEAD", "--", ...skipped);
    return gitIn(dir, env, "write-tree");
  };
  const same = (dir = repo) => { const before = fs.readFileSync(join(dir === repo ? join(repo, ".git") : git("rev-parse", "--path-format=absolute", "--git-path", `worktrees/linked`), "index"));
    const tree = worktreeTree(dir); expect(tree).toBe(fromHead(dir));
    expect(fs.readFileSync(join(dir === repo ? join(repo, ".git") : git("rev-parse", "--path-format=absolute", "--git-path", `worktrees/linked`), "index")).equals(before)).toBe(true); return tree; };
  git("init", "-q");
  expect(() => worktreeTree(repo)).toThrow();                      // no commit yet, as before
  for (const [name, body] of Object.entries({ "a.txt": "1\n", "b.txt": "2\n", "dir/c.txt": "3\n", "run.sh": "#!/bin/sh\n", ".gitignore": "ignored/\n*.log\n", "left.txt": "left\n", "assumed.txt": "assumed\n" })) {
    fs.mkdirSync(join(repo, name, ".."), { recursive: true }); fs.writeFileSync(join(repo, name), body);
  }
  git("add", "-A"); git("commit", "-qm", "first");
  const clean = same(); expect(clean).toBe(git("rev-parse", "HEAD^{tree}"));
  fs.writeFileSync(join(repo, "a.txt"), "edited\n"); expect(same()).not.toBe(clean);          // unstaged edit
  fs.writeFileSync(join(repo, "a.txt"), "1\n"); expect(same()).toBe(clean);                   // edited back
  fs.writeFileSync(join(repo, "a.txt"), "9\n"); expect(same()).not.toBe(clean);               // same size, new content
  fs.writeFileSync(join(repo, "new.txt"), "new\n"); fs.mkdirSync(join(repo, "ignored")); fs.writeFileSync(join(repo, "ignored", "x"), "x"); fs.writeFileSync(join(repo, "out.log"), "log");
  const untracked = same();
  fs.writeFileSync(join(repo, "out.log"), "more log"); expect(same()).toBe(untracked);          // ignored files are not part of it
  git("add", "new.txt"); fs.writeFileSync(join(repo, "new.txt"), "newer\n"); same();           // staged, then edited again
  fs.rmSync(join(repo, "b.txt")); same();                                                       // deleted, not staged
  git("rm", "-q", "--cached", "dir/c.txt"); same();                                            // out of the index, still on disk
  git("mv", "run.sh", "moved.sh"); fs.chmodSync(join(repo, "moved.sh"), 0o755); same();         // renamed, mode changed
  fs.symlinkSync("a.txt", join(repo, "link")); same();
  git("add", "-N", "link"); same();                                                             // intent to add
  git("commit", "-qam", "second"); same();
  git("update-index", "--skip-worktree", "left.txt"); fs.writeFileSync(join(repo, "left.txt"), "changed locally\n"); same();
  git("update-index", "--no-skip-worktree", "left.txt"); git("checkout", "-q", "--", "left.txt");
  git("update-index", "--assume-unchanged", "assumed.txt"); fs.writeFileSync(join(repo, "assumed.txt"), "changed though assumed not\n");
  expect(same()).not.toBe(git("write-tree"));                                                  // the edit git is told to assume away still counts
  git("update-index", "--no-assume-unchanged", "assumed.txt"); git("commit", "-qam", "third");
  // An unmerged index.
  git("checkout", "-qb", "side", "HEAD~1"); fs.writeFileSync(join(repo, "a.txt"), "side\n"); git("commit", "-qam", "side");
  Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "merge", "master", "main", "-q"]);
  fs.writeFileSync(join(repo, "a.txt"), "theirs\n"); git("commit", "-qam", "side again"); git("checkout", "-q", "-");
  fs.writeFileSync(join(repo, "a.txt"), "ours\n"); git("commit", "-qam", "ours");
  expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "merge", "side"]).exitCode).not.toBe(0);
  expect(git("ls-files", "-u")).not.toBe(""); same();
  git("merge", "--abort");
  // A linked worktree keeps its index under the main repository.
  const linked = join(fs.mkdtempSync(join(tmpdir(), "workflow-git-linked-")), "linked");
  git("worktree", "add", "-q", linked, "-b", "linked-branch"); fs.writeFileSync(join(linked, "a.txt"), "in the linked worktree\n"); fs.writeFileSync(join(linked, "more.txt"), "more\n");
  same(linked);
}, 120_000);

// Check all consumers of codeChanges against actual Git trees, without inspecting document bytes.
test("docs assets and scripts do not invalidate code evidence while product changes still do", () => {
  const { wt } = repo(), before = sh(wt, "git", "rev-parse", "HEAD");
  mkdirSync(join(wt, "docs", "assets"), { recursive: true });
  for (const path of ["docs/assets/draw.py", "docs/assets/map.svg", "docs/AGENTS.md"])
    writeFileSync(join(wt, path), "arbitrary document content\n");
  sh(wt, "git", "add", "docs"); sh(wt, "git", "commit", "-qm", "documents");
  expect(codeChanges(wt, before, "HEAD", () => { throw new Error("docs content must not be read for classification"); })).toEqual([]);
  writeFileSync(join(wt, "a.txt"), "product changed\n"); sh(wt, "git", "commit", "-qam", "product");
  expect(codeChanges(wt, before, "HEAD", () => undefined)).toEqual(["a.txt"]);
});

test("files kept in a linked worktree's scratch directory are no code change and the cache is named after the repository", () => {
  const { dir, wt } = repo(), linked = join(dir, "other-name");
  sh(wt, "git", "worktree", "add", "-q", linked, "-b", "work");
  const before = worktreeTree(linked);
  const places = scratchPlaces(linked);
  expect(places.scratch).toBe(join(linked, ".orca-tmp"));
  expect(basename(places.cache)).toBe("wt");
  mkdirSync(places.scratch); writeFileSync(join(places.scratch, "app.apk"), "big\n");
  expect(worktreeTree(linked)).toBe(before);
  expect(sh(linked, "git", "status", "--porcelain")).toBe("");
  scratchPlaces(linked);
  expect(readFileSync(join(wt, ".git", "info", "exclude"), "utf8").split("\n").filter(line => line === "/.orca-tmp/")).toHaveLength(1);
});

test("a directory outside Git has no scratch directory, only the cache named after it", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "workflow-git-")), "plain");
  mkdirSync(dir);
  expect(scratchPlaces(dir)).toEqual({ cache: join(process.env.HOME!, ".cache", "plain") });
});
