import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { resolve } from "node:path";

// refreshed_ms is not stored: it is when the holder last touched its owner record.
type Owner = { pid: number; host: string; token: string; started_at: string; refreshed_ms?: number };
const lockPath = (runDir: string) => resolve(runDir, "runner.lock");
const ownerPath = (runDir: string) => resolve(lockPath(runDir), "owner.json");

export function readRunLock(runDir: string): Owner | null {
  if (!existsSync(lockPath(runDir))) return null;
  try { return { ...JSON.parse(readFileSync(ownerPath(runDir), "utf8")), refreshed_ms: statSync(ownerPath(runDir)).mtimeMs } as Owner; }
  catch { throw new Error(`runner lock has no valid owner: ${lockPath(runDir)}; if no runner is running for this Run, remove it with unlock-stale (any --expected-pid)`); }
}

// A holder touches its owner record every minute while it lives. Another host's process cannot be looked at
// (another machine sharing the Run directory, or this container before it was rebuilt under a new hostname):
// its lock counts as live until it has gone this long untouched.
export const FOREIGN_LOCK_STALE_MS = 30 * 60_000;
const REFRESH_SECONDS = 60;

export function ownerIsLive(owner: Owner) {
  if (owner.host !== hostname()) return owner.refreshed_ms === undefined || Date.now() - owner.refreshed_ms < FOREIGN_LOCK_STALE_MS;
  try { process.kill(owner.pid, 0); return true; }
  catch (error: any) { return error?.code !== "ESRCH"; }
}

export function acquireRunLock(runDir: string) {
  mkdirSync(runDir, { recursive: true });
  const path = lockPath(runDir);
  try { mkdirSync(path); }
  catch (error: any) {
    if (error?.code !== "EEXIST") throw error;
    const owner = readRunLock(runDir);
    throw new Error(`runner already locked by ${owner?.host}:${owner?.pid}; ${owner && ownerIsLive(owner) ? "process is live" : "stale lock requires explicit unlock-stale"}: ${path}`);
  }
  const owner: Owner = { pid: process.pid, host: hostname(), token: randomUUID(), started_at: new Date().toISOString() };
  writeFileSync(ownerPath(runDir), JSON.stringify(owner, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  // A separate process does the touching: the runner's own steps may block its event loop for long. It stops
  // with the runner, and never recreates a record that is gone (touch -c).
  const refresher = Bun.spawn(["sh", "-c", `while kill -0 ${process.pid} 2>/dev/null && [ -f "$0" ]; do touch -c "$0"; sleep ${REFRESH_SECONDS}; done`, ownerPath(runDir)],
    { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  refresher.unref();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    refresher.kill();
    const current = readRunLock(runDir);
    if (current?.token !== owner.token) throw new Error(`runner lock ownership changed: ${path}`);
    unlinkSync(ownerPath(runDir));
    rmdirSync(path);
  };
}

// The owner record is written right after the directory is made, so one still missing after this long
// means the holder was killed in between.
const OWNERLESS_MS = 60_000;
const ownerless = (lock: string) => { try { return Date.now() - statSync(lock).mtimeMs >= OWNERLESS_MS; } catch { return false; } };

export function unlockStaleRun(runDir: string, expectedPid: number) {
  let owner: Owner | null;
  try { owner = readRunLock(runDir); }
  catch {
    // No owner to check: only its age says no runner is still setting it up.
    if (!ownerless(lockPath(runDir))) throw new Error("runner lock is being created; retry in a minute");
    rmSync(lockPath(runDir), { recursive: true, force: true });
    return;
  }
  if (!owner || owner.pid !== expectedPid) throw new Error("runner lock owner PID differs; inspect before unlocking");
  if (owner.host !== hostname() && ownerIsLive(owner)) throw new Error(`runner lock belongs to another host (${owner.host}) and was refreshed within ${FOREIGN_LOCK_STALE_MS / 60_000} minutes; inspect it there`);
  if (ownerIsLive(owner)) throw new Error(`runner ${owner.pid} is still live`);
  unlinkSync(ownerPath(runDir));
  rmdirSync(lockPath(runDir));
}

// A short-lived lock directory that records its holder, so one left by a killed process does not block
// for ever: a later caller on this host takes it over once that process is gone (or, with no owner
// record, once it is old). Returns the release function, or null while another process holds it.
export function acquireDirLock(lock: string): (() => void) | null {
  const ownerFile = resolve(lock, "owner.json"), me = { host: hostname(), pid: process.pid, at: new Date().toISOString() };
  const readOwner = () => { try { return JSON.parse(readFileSync(ownerFile, "utf8")); } catch { return undefined; } };
  const stale = () => { const owner = readOwner(); return owner ? owner.host === hostname() && Number.isInteger(owner.pid) && !ownerIsLive(owner) : ownerless(lock); };
  try { mkdirSync(lock); }
  catch (error: any) {
    if (error?.code !== "EEXIST" || !stale()) return null;
    // Two callers may see the same dead holder: takeovers go one at a time, and the holder is looked at
    // again inside, so a lock the other caller has just taken is never removed.
    const takeover = `${lock}.takeover`;
    if (ownerless(takeover)) rmSync(takeover, { recursive: true, force: true }); // left by a killed takeover
    try { mkdirSync(takeover); } catch { return null; }
    try {
      if (!stale()) return null;
      rmSync(lock, { recursive: true, force: true });
      try { mkdirSync(lock); } catch { return null; }
      writeFileSync(ownerFile, JSON.stringify(me));
    } finally { rmSync(takeover, { recursive: true, force: true }); }
  }
  if (!existsSync(ownerFile)) writeFileSync(ownerFile, JSON.stringify(me));
  // Released only while it is still this process's lock.
  return () => { const owner = readOwner(); if (owner?.pid === me.pid && owner?.host === me.host && owner?.at === me.at) rmSync(lock, { recursive: true, force: true }); };
}
