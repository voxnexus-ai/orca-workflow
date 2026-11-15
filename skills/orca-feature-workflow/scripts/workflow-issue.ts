import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { githubReadFailure } from "./workflow-github";

// url and number are null when the repository has Issues turned off; closed marks an Issue the user closed.
type LinkedIssue = { run_id: string; spec_sha256: string; url: string | null; number: number | null; repository: string; issues_disabled?: true; closed?: true };

export function ensureLinkedIssue(input: { runId: string; request: string; specPath: string; specSha: string; worktree: string; artifactPath: string; acceptedSpecSha?: string; relatedPr?: string; expectedUrl?: string; existingUrl?: string; ghBin?: string }): LinkedIssue {
  const gh = (args: string[]) => {
    const result = spawnSync(input.ghBin ?? "gh", args, { cwd: input.worktree, encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
    if (result.error || result.status !== 0) {
      const operation = `gh ${args.slice(0, 2).join(" ")}`, detail = result.error?.message ?? result.stderr.trim();
      if (["view", "list"].includes(args[1])) throw githubReadFailure(operation, detail, (result.error as NodeJS.ErrnoException)?.code);
      throw new Error(`${operation} failed: ${detail}`); // A write may have succeeded; never blindly repeat it.
    }
    return result.stdout.trim();
  };
  const repo = JSON.parse(gh(["repo", "view", "--json", "nameWithOwner,hasIssuesEnabled"]));
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo.nameWithOwner) || !repo.hasIssuesEnabled && input.existingUrl) throw new Error("repository has no usable GitHub Issues");
  if (!repo.hasIssuesEnabled) {
    // Issues turned off: the Run goes on without one (the PR then has no Closes line), and the artifact says so.
    const none: LinkedIssue = { run_id: input.runId, spec_sha256: input.specSha, url: null, number: null, repository: repo.nameWithOwner, issues_disabled: true };
    mkdirSync(dirname(input.artifactPath), { recursive: true });
    writeFileSync(input.artifactPath, JSON.stringify(none, null, 2) + "\n", { mode: 0o600 });
    return none;
  }
  const marker = `<!-- orca-workflow-run:${input.runId} -->`;
  const specRelative = relative(input.worktree, input.specPath);
  if (!specRelative || specRelative.startsWith("..") || specRelative.startsWith("/")) throw new Error("iteration Spec must be within the Git worktree; send the Run back to the Spec (resume --back-to spec --reason \"move the Spec into the worktree\")");
  const body = `${marker}\n\n${input.request}\n\n迭代 Spec：\`${specRelative}\`\n当前文档 SHA256：\`${input.specSha}\`\n${input.acceptedSpecSha && input.acceptedSpecSha !== input.specSha ? `审查通过时 SHA256：\`${input.acceptedSpecSha}\`\n` : ""}\n实施和验收以该 Spec 为准。\n${input.relatedPr ? `\n关联 PR：${input.relatedPr}\n` : ""}`;
  const bodyFile = resolve(dirname(input.artifactPath), "issue-body.md");
  mkdirSync(dirname(bodyFile), { recursive: true });
  if (input.existingUrl) {
    // The Run was started from an Issue the user wrote: keep its text, and record the Spec (and
    // later the PR) as comments. Each comment carries a tag, so a retry does not post it twice.
    const issue = JSON.parse(gh(["issue", "view", input.existingUrl, "--repo", repo.nameWithOwner, "--json", "number,url,state,comments"]));
    if (issue.url !== input.existingUrl || !Number.isInteger(issue.number) || !issue.url.startsWith(`https://github.com/${repo.nameWithOwner}/issues/`)) {
      throw new Error(`Issue ${input.existingUrl} is not in ${repo.nameWithOwner}`);
    }
    // A closed Issue still gets the record; the caller tells the coordinator, who asks whether the user meant to cancel.
    const tag = `<!-- orca-workflow-run:${input.runId} spec:${input.specSha}${input.relatedPr ? ` pr:${input.relatedPr}` : ""} -->`;
    if (!(issue.comments ?? []).some((comment: any) => String(comment.body ?? "").includes(tag))) {
      writeFileSync(bodyFile, `${tag}\n\n${body.slice(marker.length).trim()}\n`, { mode: 0o600 });
      gh(["issue", "comment", issue.url, "--repo", repo.nameWithOwner, "--body-file", bodyFile]);
    }
    const linked: LinkedIssue = { run_id: input.runId, spec_sha256: input.specSha, url: issue.url, number: issue.number, repository: repo.nameWithOwner, ...(issue.state !== "OPEN" ? { closed: true as const } : {}) };
    writeFileSync(input.artifactPath, JSON.stringify(linked, null, 2) + "\n", { mode: 0o600 });
    return linked;
  }
  writeFileSync(bodyFile, body, { mode: 0o600 });
  const issues = JSON.parse(gh(["issue", "list", "--repo", repo.nameWithOwner, "--state", "all", "--limit", "5000", "--json", "number,body,url"]));
  const matching = issues.filter((item: any) => typeof item.body === "string" && item.body.includes(marker));
  if (matching.length > 1) throw new Error(`multiple GitHub Issues contain Run marker ${input.runId}`);
  if (input.expectedUrl && (matching.length !== 1 || matching[0].url !== input.expectedUrl)) {
    throw new Error(`linked Issue ${input.expectedUrl} is missing or changed; refusing to create another`);
  }
  let url: string;
  if (matching.length === 1) {
    url = matching[0].url;
    if (matching[0].body !== body) gh(["issue", "edit", url, "--repo", repo.nameWithOwner, "--body-file", bodyFile]);
  } else {
    url = gh(["issue", "create", "--repo", repo.nameWithOwner, "--title", input.request.slice(0, 120), "--body-file", bodyFile]);
  }
  const actual = JSON.parse(gh(["issue", "view", url, "--repo", repo.nameWithOwner, "--json", "number,body,url"]));
  if (actual.url !== url || actual.body !== body || !Number.isInteger(actual.number)) throw new Error("GitHub Issue did not retain the accepted Spec binding");
  const artifact: LinkedIssue = { run_id: input.runId, spec_sha256: input.specSha, url, number: actual.number, repository: repo.nameWithOwner };
  writeFileSync(input.artifactPath, JSON.stringify(artifact, null, 2) + "\n", { mode: 0o600 });
  return artifact;
}
