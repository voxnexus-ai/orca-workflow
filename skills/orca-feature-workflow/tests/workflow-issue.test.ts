import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureLinkedIssue } from "../scripts/workflow-issue";

test("linked Issue is created once and updated when accepted Spec changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-issue-"));
  const gh = join(dir, "fake-gh");
  const statePath = join(dir, "remote.json");
  writeFileSync(statePath, JSON.stringify({ issue: null, creates: 0, edits: 0 }));
  writeFileSync(gh, `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
const path = ${JSON.stringify(statePath)};
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(path, "utf8"));
if (args[0] === "repo") { console.log(JSON.stringify({nameWithOwner:"example/repo",hasIssuesEnabled:true})); process.exit(0); }
if (args[0] === "issue" && args[1] === "list") { console.log(JSON.stringify(state.issue ? [state.issue] : [])); process.exit(0); }
if (args[0] === "issue" && args[1] === "create") {
  state.creates++; state.issue = {number:1,url:"https://github.com/example/repo/issues/1",body:readFileSync(args[args.indexOf("--body-file")+1],"utf8")};
  writeFileSync(path,JSON.stringify(state)); console.log(state.issue.url); process.exit(0);
}
if (args[0] === "issue" && args[1] === "edit") {
  state.edits++; state.issue.body = readFileSync(args[args.indexOf("--body-file")+1],"utf8");
  writeFileSync(path,JSON.stringify(state)); process.exit(0);
}
if (args[0] === "issue" && args[1] === "view") { console.log(JSON.stringify(state.issue)); process.exit(0); }
process.exit(2);
`);
  chmodSync(gh, 0o755);
  const base = { runId: "run-1", request: "A one-line feature", specPath: join(dir, "spec.md"), worktree: dir,
    artifactPath: join(dir, "issue.json"), ghBin: gh };
  const first = ensureLinkedIssue({ ...base, specSha: "sha-v1" });
  expect(first.number).toBe(1);
  ensureLinkedIssue({ ...base, specSha: "sha-v1" });
  expect(JSON.parse(readFileSync(statePath, "utf8"))).toMatchObject({ creates: 1, edits: 0 });
  ensureLinkedIssue({ ...base, specSha: "sha-v2", acceptedSpecSha: "sha-v1", relatedPr: "https://github.com/example/repo/pull/2", expectedUrl: first.url });
  const remote = JSON.parse(readFileSync(statePath, "utf8"));
  expect(remote).toMatchObject({ creates: 1, edits: 1 });
  expect(remote.issue.body).toContain("sha-v2");
  expect(remote.issue.body).toContain("审查通过时 SHA256：`sha-v1`");
  expect(remote.issue.body).toContain("https://github.com/example/repo/pull/2");
  expect(JSON.parse(readFileSync(base.artifactPath, "utf8")).spec_sha256).toBe("sha-v2");
  writeFileSync(statePath, JSON.stringify({ ...remote, issue: null }));
  expect(() => ensureLinkedIssue({ ...base, specSha: "sha-v3", expectedUrl: first.url })).toThrow("refusing to create another");
});

test("a Run started from an Issue keeps the Issue text and records the Spec and PR as comments, once each", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-issue-existing-"));
  const gh = join(dir, "fake-gh"), statePath = join(dir, "remote.json");
  const url = "https://github.com/example/repo/issues/7";
  writeFileSync(statePath, JSON.stringify({ issue: { number: 7, url, state: "OPEN", body: "用户写的需求", comments: [] }, creates: 0, edits: 0 }));
  writeFileSync(gh, `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
const path = ${JSON.stringify(statePath)}, args = process.argv.slice(2), state = JSON.parse(readFileSync(path, "utf8"));
if (args[0] === "repo") { console.log(JSON.stringify({nameWithOwner:"example/repo",hasIssuesEnabled:true})); process.exit(0); }
if (args[0] === "issue" && args[1] === "view") { console.log(JSON.stringify(state.issue)); process.exit(0); }
if (args[0] === "issue" && args[1] === "comment") { state.issue.comments.push({ body: readFileSync(args[args.indexOf("--body-file")+1], "utf8") }); writeFileSync(path, JSON.stringify(state)); process.exit(0); }
process.exit(2);
`);
  chmodSync(gh, 0o755);
  const base = { runId: "run-7", request: "用户写的需求", specPath: join(dir, "spec.md"), worktree: dir, artifactPath: join(dir, "issue.json"), ghBin: gh, existingUrl: url };
  expect(ensureLinkedIssue({ ...base, specSha: "sha-1" })).toMatchObject({ number: 7, url, spec_sha256: "sha-1" });
  ensureLinkedIssue({ ...base, specSha: "sha-1" });
  ensureLinkedIssue({ ...base, specSha: "sha-2", relatedPr: "https://github.com/example/repo/pull/8", expectedUrl: url });
  const remote = JSON.parse(readFileSync(statePath, "utf8"));
  expect(remote.issue.body).toBe("用户写的需求");
  expect(remote.issue.comments).toHaveLength(2);
  expect(remote.issue.comments[1].body).toContain("https://github.com/example/repo/pull/8");
  // An Issue of another repository is refused even though gh can show it by URL.
  const other = "https://github.com/someone/else/issues/7";
  writeFileSync(statePath, JSON.stringify({ ...remote, issue: { ...remote.issue, url: other } }));
  expect(() => ensureLinkedIssue({ ...base, existingUrl: other, specSha: "sha-x" })).toThrow("is not in example/repo");
  // A closed Issue still gets the Spec as a comment; the caller tells the coordinator, who asks whether the user meant to cancel.
  remote.issue.state = "CLOSED"; writeFileSync(statePath, JSON.stringify(remote));
  expect(ensureLinkedIssue({ ...base, specSha: "sha-3" })).toMatchObject({ number: 7, closed: true });
  expect(JSON.parse(readFileSync(statePath, "utf8")).issue.comments).toHaveLength(3);
});

test("a repository with Issues turned off goes on without an Issue and records that", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-issue-off-"));
  const gh = join(dir, "fake-gh"), calls = join(dir, "calls.txt");
  writeFileSync(gh, `#!/bin/sh\necho "$*" >> '${calls}'\nif [ "$1" = repo ]; then echo '{"nameWithOwner":"example/repo","hasIssuesEnabled":false}'; exit 0; fi\nexit 2\n`);
  chmodSync(gh, 0o755);
  const artifactPath = join(dir, "issue.json");
  const result = ensureLinkedIssue({ runId: "run-off", request: "r", specPath: join(dir, "spec.md"), specSha: "sha-1", worktree: dir, artifactPath, ghBin: gh });
  expect(result).toMatchObject({ run_id: "run-off", spec_sha256: "sha-1", url: null, issues_disabled: true, repository: "example/repo" });
  expect(JSON.parse(readFileSync(artifactPath, "utf8"))).toEqual(result);
  expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["repo view --json nameWithOwner,hasIssuesEnabled"]);
});
