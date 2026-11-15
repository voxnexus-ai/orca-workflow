// Loaded before every test file (bunfig.toml).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// The per-test timeout is given on the command line (bun test --timeout 30000): this Bun version reads it
// neither from bunfig nor from setDefaultTimeout here.
// Every runner a test starts uses the stand-in judge, never a real agent, and retries without waiting long.
process.env.ORCA_WORKFLOW_JUDGE_BIN ??= resolve(import.meta.dir, "fake-judge.ts");
process.env.ORCA_WORKFLOW_RETRY_WAITS_MS ??= "1,1";
// A runner stopped by an Orca outage stops at once, as before, unless a test asks for its waits.
process.env.ORCA_WORKFLOW_OUTAGE_WAITS_SECONDS ??= "none";
// Nothing a test runs writes into the user's live workflow state (dispatch receipts, the mail watcher's root).
process.env.ORCA_DISPATCH_RECEIPT_DIR ??= mkdtempSync(join(tmpdir(), "orca-dispatch-receipts-"));
process.env.ORCA_WORKFLOW_STATE_ROOT ??= mkdtempSync(join(tmpdir(), "orca-workflow-state-"));
process.env.ORCA_DISPATCH_STARTUP_SECONDS ??= "0";
// The runner's rests between rounds and while a PR's checks run: tests start hundreds of runners, each of which would sit idle through them.
process.env.ORCA_WORKFLOW_POLL_MS ??= "20";
process.env.ORCA_WORKFLOW_MERGE_POLL_MS ??= "0";
// A long wait on a person keeps the Run's ordinary pace in tests (the slower rounds have their own test).
process.env.ORCA_WORKFLOW_WAIT_REST_SECONDS ??= "0";
