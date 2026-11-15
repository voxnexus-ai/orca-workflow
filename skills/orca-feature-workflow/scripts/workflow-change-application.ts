// Recover interrupted replacement of the accepted Spec and Plan without widening authorization.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { acquireDirLock } from "./workflow-run-lock";

const digest = (body: Buffer) => createHash("sha256").update(body).digest("hex");
const journalPath = (dir: string) => resolve(dir, "change-application.json");
type Replacement = { path: string; body: Buffer };
type Journal = { id: string; pid: number; host: string; state_sha256: string;
  files: Array<{ path: string; target: string; before: string; after: string; mode: number }> };
function atomicWrite(path: string, body: Buffer | string, mode: number, exclusive = false) {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, body, { mode });
  try {
    if (exclusive) linkSync(temp, path); else renameSync(temp, path);
  } finally { if (existsSync(temp)) unlinkSync(temp); }
}
function begin(dir: string, files: Replacement[]): string {
  const path = journalPath(dir);
  if (existsSync(path)) throw new Error("an earlier change application needs recovery");
  if (new Set(files.map(item => resolve(item.path))).size !== files.length) throw new Error("change application requires distinct accepted files");
  const identities = files.map(item => { const stat = statSync(item.path); return `${stat.dev}:${stat.ino}`; });
  if (new Set(identities).size !== files.length) throw new Error("accepted Spec and Plan refer to the same file");
  const journal: Journal = { id: randomUUID(), pid: process.pid, host: hostname(),
    state_sha256: digest(readFileSync(resolve(dir, "workflow-state.json"))),
    files: files.map(item => ({ path: resolve(item.path), target: realpathSync(item.path), before: readFileSync(item.path).toString("base64"),
      after: item.body.toString("base64"), mode: statSync(item.path).mode & 0o777 })) };
  atomicWrite(path, JSON.stringify(journal) + "\n", 0o600, true);
  return journal.id;
}
function recover(dir: string, ownFailure = false): void {
  const path = journalPath(dir);
  if (!existsSync(path)) return;
  const journal = JSON.parse(readFileSync(path, "utf8")) as Journal;
  const rawState = readFileSync(resolve(dir, "workflow-state.json"));
  const state = JSON.parse(rawState.toString());
  if (!journal.id || !Number.isInteger(journal.pid) || journal.pid < 1 || !Array.isArray(journal.files) || journal.files.length !== 2 ||
      new Set(journal.files.map(file => file.path)).size !== 2 || journal.files.some(file =>
        typeof file.path !== "string" || typeof file.target !== "string" || typeof file.before !== "string" || typeof file.after !== "string" ||
        !Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777))
    throw new Error("invalid change application recovery record; inspect before recovery");
  if (state.change_application_id === journal.id) { unlinkSync(path); return; }
  if (journal.host !== hostname()) throw new Error("change application belongs to another host; inspect before recovery");
  if (!(ownFailure && journal.pid === process.pid)) {
    let live = true;
    try { process.kill(journal.pid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") live = false;
      else throw error;
    }
    if (live) throw new Error("change application is still active; retry after its controller settles");
  }
  if (digest(rawState) !== journal.state_sha256) throw new Error("change application state changed; inspect before recovery");
  // Check all files first: an unrelated edit must never cause partial rollback.
  for (const file of journal.files) {
    if (realpathSync(file.path) !== file.target) throw new Error(`change application file target changed: ${file.path}; inspect before recovery`);
    const actual = digest(readFileSync(file.path));
    if (actual !== digest(Buffer.from(file.before, "base64")) && actual !== digest(Buffer.from(file.after, "base64")))
      throw new Error(`change application file changed: ${file.path}; inspect before recovery`);
  }
  // Match normal accepted-file writes: preserve symlinks and hard-linked file identity.
  for (const file of journal.files) writeFileSync(file.target, Buffer.from(file.before, "base64"));
  unlinkSync(path);
}
function finish(dir: string, id?: string): void {
  const path = journalPath(dir);
  if (!existsSync(path)) return;
  const journal = JSON.parse(readFileSync(path, "utf8")) as Journal;
  if (journal.id !== id) throw new Error("change application commit does not match its recovery record");
  unlinkSync(path);
}

function underChangeLock<T>(dir: string, operation: () => T): T {
  const release = acquireDirLock(resolve(dir, "change-application.lock"));
  if (!release) throw new Error("another controller is checking change application recovery; retry after it settles");
  try { return operation(); } finally { release(); }
}
export function beginChangeApplication(dir: string, files: Replacement[]): string {
  return underChangeLock(dir, () => begin(dir, files));
}
export function recoverChangeApplication(dir: string, ownFailure = false): void {
  if (!existsSync(journalPath(dir))) return;
  return underChangeLock(dir, () => recover(dir, ownFailure));
}
export function finishChangeApplication(dir: string, id?: string): void {
  if (!existsSync(journalPath(dir))) return;
  return underChangeLock(dir, () => finish(dir, id));
}
