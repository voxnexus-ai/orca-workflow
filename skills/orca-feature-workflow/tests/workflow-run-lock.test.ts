import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { acquireDirLock, acquireRunLock, FOREIGN_LOCK_STALE_MS, ownerIsLive, readRunLock, unlockStaleRun } from "../scripts/workflow-run-lock";

test("one coordinator owns a Run and releases its lock", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-run-lock-"));
  const release = acquireRunLock(dir);
  expect(readRunLock(dir)?.pid).toBe(process.pid);
  expect(() => acquireRunLock(dir)).toThrow("runner already locked");
  expect(() => unlockStaleRun(dir, process.pid)).toThrow("still live");
  release();
  expect(existsSync(join(dir, "runner.lock"))).toBe(false);
  const again = acquireRunLock(dir);
  again();
});

test("a lock directory left without an owner record is recoverable by unlock-stale once it is not being created", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-run-lock-no-owner-"));
  mkdirSync(join(dir, "runner.lock")); // the holder was killed before it wrote owner.json
  expect(() => acquireRunLock(dir)).toThrow("unlock-stale");
  expect(() => unlockStaleRun(dir, 12345)).toThrow("being created"); // a fresh one may still get its owner
  const old = new Date(Date.now() - 120_000); utimesSync(join(dir, "runner.lock"), old, old);
  unlockStaleRun(dir, 12345);
  expect(existsSync(join(dir, "runner.lock"))).toBe(false);
  acquireRunLock(dir)();
});

test("a dead holder's lock is taken over one caller at a time, and a release never removes another holder's lock", () => {
  const dir = mkdtempSync(join(tmpdir(), "dir-lock-")), lock = join(dir, "x.lock");
  const dead = Bun.spawnSync(["true"]).pid;
  mkdirSync(lock); writeFileSync(join(lock, "owner.json"), JSON.stringify({ host: hostname(), pid: dead, at: "then" }));
  // Another caller is in the middle of taking it over: this one stands back.
  mkdirSync(`${lock}.takeover`);
  expect(acquireDirLock(lock)).toBeNull();
  rmSync(`${lock}.takeover`, { recursive: true });
  const release = acquireDirLock(lock)!;
  expect(release).not.toBeNull();
  expect(JSON.parse(readFileSync(join(lock, "owner.json"), "utf8")).pid).toBe(process.pid);
  expect(existsSync(`${lock}.takeover`)).toBe(false);
  // Someone else holds it now (say, after a takeover of their own): this release leaves it alone.
  writeFileSync(join(lock, "owner.json"), JSON.stringify({ host: hostname(), pid: process.pid, at: "someone else" }));
  release();
  expect(existsSync(lock)).toBe(true);
});

test("another host's lock counts as live until it goes untouched, so a lock left by a rebuilt container can be cleared", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-run-lock-foreign-")), lock = join(dir, "runner.lock"), owner = join(lock, "owner.json");
  mkdirSync(lock);
  writeFileSync(owner, JSON.stringify({ pid: 4242, host: "old-container", token: "t", started_at: "then" }));
  // Recently refreshed: that host may still run it.
  expect(ownerIsLive(readRunLock(dir)!)).toBe(true);
  expect(() => unlockStaleRun(dir, 4242)).toThrow("another host");
  // Untouched for longer than the holder's refresh would allow: gone.
  const old = new Date(Date.now() - FOREIGN_LOCK_STALE_MS - 60_000); utimesSync(owner, old, old);
  expect(ownerIsLive(readRunLock(dir)!)).toBe(false);
  expect(() => acquireRunLock(dir)).toThrow("unlock-stale");
  unlockStaleRun(dir, 4242);
  expect(existsSync(lock)).toBe(false);
});

test("a held lock is refreshed by a process of its own while held, which stops once the lock is released", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-run-lock-refresh-")), owner = join(dir, "runner.lock", "owner.json");
  const refreshers = () => Bun.spawnSync(["ps", "-o", "args=", "-u", String(process.getuid!())]).stdout.toString().split("\n").filter(line => line.includes("touch -c") && line.includes(owner));
  const release = acquireRunLock(dir);
  expect(refreshers()).toHaveLength(1);
  release();
  const deadline = Date.now() + 20_000;
  while (refreshers().length && Date.now() < deadline) await Bun.sleep(100);
  expect(refreshers()).toHaveLength(0);
});
