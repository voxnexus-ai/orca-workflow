# Orca Workflow

**From "AI writes code" to "AI delivers".** A script-driven, multi-agent development workflow for [Orca](https://github.com/stablyai/orca). A coordinator drives one requirement through spec, plan, implementation, real-environment testing, Claude + Codex dual-model code review, docs and a pull request. After confirming startup settings, you approve the plan and merge in chat or by replying to an email.

> The skill's own instructions, prompts and templates are written in Chinese, and the agents work fine with them. Requirements and replies can be in any language.

## What's inside

| Path | What it is |
| --- | --- |
| `skills/orca-feature-workflow/` | The workflow skill. It holds the coordinator instructions (`SKILL.md`), stage configuration (`workflow.yaml`), the runner, controller and module scripts (`scripts/`), per-stage document templates (`templates/`) and tests (`tests/`). |
| `skills/cross-model-review/claude/`, `.../codex/` | The dual-model code review skill used by the `code_review` stage, with one variant per agent CLI. |
| `install.sh` | Installs both skills into Claude Code's and/or Codex's skill directories. |

## How it works

```mermaid
flowchart TD
  R[One-line requirement / GitHub Issue] --> S[Spec & acceptance criteria]
  S --> SR{Independent spec review}
  SR -- revise --> S
  SR -- pass --> P[Implementation plan]
  P --> PR{Independent plan review}
  PR -- revise --> P
  PR -- pass --> IA[/"Human: approve implementation"/]
  IA --> I[Implement + unit tests]
  I --> E[Real-environment test against the acceptance criteria]
  E -- fail --> I
  E --> CR{Claude + Codex code review}
  CR -- critical/high/medium --> I
  CR -- pass --> D[Docs update & review]
  D --> PRC[Pull request + delivery report]
  PRC --> MA[/"Human: approve merge"/]
  MA -- bug / change request --> I
  MA -- approve --> M[Merge, pinned to the approved commit]
```

- **Three roles.**
  - **The user** decides goals, real ambiguities, implementation and merge.
  - **The coordinator agent** is the Claude or Codex session you talk to. It reads progress, judges reports and exceptions, and decides the next step.
  - **The runner** (`scripts/workflow-runner.ts`) persists state, dispatches workers through Orca, verifies hand-offs and executes gates.
- **AI judges content, scripts check gates.** Writing, reviewing and testing are agent work. Scripts only check facts that can be computed exactly, such as who handed in, which version was reviewed, and whether the approval matches the current artifact hash.
- **State lives in files, not in chat.** Each run has a state directory under `~/.local/state/orca-feature-workflow/` holding the current stage, artifact SHA-256s, reviews, approvals, dispatch receipts and verbatim user answers. Sessions can end; the run continues.
- **Roles map to models in `workflow.yaml`.** For example, the PM, R&D, doc reviewer, maintainer and expert roles can each use a different provider or model, with automatic fallback when one provider runs out of quota.
- **Four modes.**
  - `full`: every stage.
  - `standard`: skips the independent spec, plan and doc reviews.
  - `light`: one-page spec and plan.
  - `fast`: a short bug note, then straight to the fix.
- **Unknown results are never retried blindly.** A timed-out dispatch is recorded as unknown and resolved by querying the original receipt, never by launching a duplicate worker.

## Requirements

- **Orca**, with its CLI on `PATH` as `orca-ide`; set `ORCA_ADE_BIN` if yours is named differently. Orca provides terminals, runs and tasks, dispatch and worker questions.
- **[Bun](https://bun.sh) ≥ 1.4.** There are no npm dependencies.
- **Claude Code and/or Codex CLI, logged in.** Both are needed for true dual review. With only one, review still runs and records why the other was unavailable.
- **[GitHub CLI](https://cli.github.com/) (`gh`), authenticated** for the project repository. It is used for issues, PRs, CI status and merge.
- **Optional:** the Gmail connector in Claude (or Codex), for approval and alert emails. Without it, all communication stays in chat.

## Install

```sh
git clone https://github.com/voxnexus-ai/orca-workflow.git
cd orca-workflow
./install.sh --dry-run   # show what would be installed
./install.sh             # install for every agent CLI found (or pass --claude / --codex)
```

Skills go to `${CLAUDE_CONFIG_DIR:-~/.claude}/skills/` and `${CODEX_HOME:-~/.codex}/skills/`. Tests are not copied. Re-running `install.sh` updates directories it installed before; it never replaces a directory it did not create unless you pass `--force`.

## Use

1. Open your project in Orca and start a Claude Code or Codex session in it.
2. Describe what you want, e.g. *"Add 'remember me' to the login page, valid for 7 days."*
3. Confirm who coordinates, the development mode, and the agents' models and reasoning settings. The coordinator then creates an isolated worktree, starts the runner, and drives the work to a PR.
4. Reply when it asks a question or requests an approval.

Optional settings:

- Model selection for one run: leave the bundled configuration in place for the defaults. To customize models, copy `skills/orca-feature-workflow/workflow.yaml` to a stable local path, edit the role models, and give the coordinator that path to pass as `start --workflow FILE`. Use model IDs available to your CLI accounts. Reasoning effort follows the CLI settings for this release.
- Approval/alert emails: pass `--mail-to`, or set `ORCA_WORKFLOW_MAIL_TO`, or put `{"to": "you@example.com"}` in `~/.config/orca-feature-workflow/mail.json`.
- GitHub Issue intake: label an issue and let an Orca automation claim it. See "从 GitHub Issue 接活" in `skills/orca-feature-workflow/SKILL.md`.
- State root: `ORCA_WORKFLOW_STATE_ROOT`.

## Develop

```sh
bun test --timeout 30000
```

## Limits

- **The approval gates protect against agent mistakes, not malicious code.** Anything with write access in the same environment can bypass them. Use GitHub branch protection for real enforcement.
- **Isolated worktrees and sessions are not a security sandbox.** Workers usually run with full permissions. Isolate with containers or OS-level controls if you need to.
- **Running many requirements in parallel is limited by your machine,** especially for heavy builds.

## License

[MIT](LICENSE)
