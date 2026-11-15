// Which agent has run out of quota, and until when: shared by every Run on this machine, so once one Run meets the
// limit the others go to the other agent straight away. The agent named in workflow.yaml stays first; the other one
// takes over only while it is out. A limit is known from the agent's own message (a fact), never guessed.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";

export type Agent = "claude" | "codex";
export const PROBE_STARTUP_CLEANUP_MS = 15_000;
export const otherAgent = (agent: Agent): Agent => agent === "claude" ? "codex" : "claude";
const quotaFile = () => process.env.ORCA_WORKFLOW_QUOTA_FILE || resolve(process.env.ORCA_WORKFLOW_STATE_ROOT || resolve(homedir(), ".local/state/orca-feature-workflow"), "agent-quota.json");

type QuotaMark = { until: string; reason: string; at: string; generation?: string };
type Probe = { token: string; expires: number; next: number; mark: string };
type Record_ = Partial<Record<Agent, QuotaMark>> & { probes?: Partial<Record<Agent, Probe>>;
  hint_probes?: Record<string, { token: string; expires: number }>;
  hint_cooldowns?: Record<string, number> };
function load(): Record_ { try { return existsSync(quotaFile()) ? JSON.parse(readFileSync(quotaFile(), "utf8")) : {}; } catch { return {}; } }

// Out of quota now: marked, and the time it said it resets has not come.
export const outOfQuota = (agent: Agent, now = Date.now()) => { const mark = load()[agent]; return !!mark && Date.parse(mark.until) > now; };
export const quotaUntil = (agent: Agent) => load()[agent]?.until;

function locked<T>(operation: () => T): T {
  const file = quotaFile(), lock = `${file}.lock`;
  mkdirSync(dirname(file), { recursive: true });
  const token = randomUUID(), ownerName = `owner-${token}.json`;
  const candidate = mkdtempSync(`${lock}-candidate-`);
  writeFileSync(resolve(candidate, ownerName), JSON.stringify({ pid: process.pid, host: hostname(), token }));
  let held = false;
  try {
    for (let tries = 0; tries < 200 && !held; tries++) {
      // The directory is populated before publication. A stale reaper's rmdir
      // cannot remove a replacement owner's nonempty directory.
      try { renameSync(candidate, lock); held = true; }
      catch {
        try {
          const names = readdirSync(lock);
          if (names.length === 1 && /^owner-[\w-]+\.json$/.test(names[0])) {
            const path = resolve(lock, names[0]), owner = JSON.parse(readFileSync(path, "utf8"));
            if (owner.host === hostname() && Number.isInteger(owner.pid) && owner.pid > 0 && Date.now() - statSync(path).mtimeMs > 10_000) {
              let dead = false;
              try { process.kill(owner.pid, 0); } catch (error: any) { dead = error.code === "ESRCH"; }
              // Remove only the dead owner's unique file. ENOENT means another
              // reaper already won; it must not proceed to remove the directory.
              if (dead) { unlinkSync(path); rmdirSync(lock); }
            }
          }
        } catch { /* live, unknown, legacy file lock, or another reaper: do not steal */ }
        Bun.sleepSync(10);
      }
    }
    if (!held) throw new Error("quota lock unavailable; no quota state was written");
    return operation();
  } finally {
    if (held) {
      try { unlinkSync(resolve(lock, ownerName)); rmdirSync(lock); } catch { /* never release another owner's lock */ }
    } else rmSync(candidate, { recursive: true, force: true });
  }
}
function save(marks: Record_) {
  const file = quotaFile(), tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(marks, null, 2) + "\n");
  renameSync(tmp, file);
}
const markIdentity = (mark: QuotaMark) => mark.generation ?? createHash("sha256").update(JSON.stringify(mark)).digest("hex");

export type QuotaProbeResult = { available: boolean; limit?: { until: Date; line: string } };
// A screen match is only a hint. Share the concurrent lease per provider/model, while a successful
// check cools down only that terminal; another worker may really have exhausted its quota meanwhile.
export function probeQuotaHint(agent: Agent, model: string, terminal: string, probe: () => QuotaProbeResult,
  options: { now?: () => number; cooldownMs?: number; leaseMs?: number } = {}): QuotaProbeResult | undefined {
  const now = options.now ?? Date.now, cooldownMs = options.cooldownMs ?? 5 * 60_000,
    leaseMs = options.leaseMs ?? 90_000, key = `${agent}:${model}`, scope = `${key}:${terminal}`, token = randomUUID();
  const acquired = locked(() => {
    const marks = load(), prior = marks.hint_probes?.[key], time = now();
    if (prior && time < prior.expires || time < (marks.hint_cooldowns?.[scope] ?? 0)) return false;
    marks.hint_probes = { ...marks.hint_probes, [key]: { token, expires: time + leaseMs } };
    marks.hint_cooldowns = Object.fromEntries(Object.entries(marks.hint_cooldowns ?? {}).filter(([, until]) => until > time));
    save(marks);
    return true;
  });
  if (!acquired) return undefined;
  let result: QuotaProbeResult | undefined;
  try { result = probe(); return result; }
  finally {
    try {
      locked(() => {
        const marks = load(), current = marks.hint_probes?.[key];
        if (current?.token !== token) return;
        marks.hint_probes![key] = { ...current, expires: 0 };
        if (!result?.limit) marks.hint_cooldowns = { ...marks.hint_cooldowns, [scope]: now() + cooldownMs };
        save(marks);
      });
    } catch (error) {
      // The lease expires on its own. A failed cleanup must not hide a confirmed provider result.
      console.error(JSON.stringify({ event: "quota_hint_lease_cleanup_failed", agent, model, error: String(error) }));
    }
  }
}
// A shared negative cache can become stale before its advertised reset. Only a caller
// actually needing this provider requests a bounded recheck; reads never launch agents.
export function revalidateQuota(agent: Agent, probe: (timeoutMs: number) => QuotaProbeResult, options: { now?: () => number; timeoutMs?: number; cooldownMs?: number } = {}): boolean {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 45_000, cooldownMs = options.cooldownMs ?? 5 * 60_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(cooldownMs) || cooldownMs < 0) throw new Error("invalid quota revalidation bounds");
  const token = randomUUID();
  let identity = "";
  const acquired = locked(() => {
    const marks = load(), mark = marks[agent], time = now();
    if (!mark || Date.parse(mark.until) <= time) return false;
    const previous = marks.probes?.[agent];
    if (time < Date.parse(mark.at) + cooldownMs || (previous && (time < previous.expires || time < previous.next))) return false;
    identity = markIdentity(mark);
    marks.probes = { ...marks.probes, [agent]: { token, expires: time + timeoutMs + PROBE_STARTUP_CLEANUP_MS, next: time + cooldownMs, mark: identity } };
    save(marks); return true;
  });
  if (!acquired) return !outOfQuota(agent, now());
  let result: QuotaProbeResult = { available: false };
  try { result = probe(timeoutMs); } catch { /* authentication, transport and unknown failures keep the mark */ }
  return locked(() => {
    const marks = load(), claim = marks.probes?.[agent], mark = marks[agent];
    if (claim?.token !== token || !mark || markIdentity(mark) !== identity) return !outOfQuota(agent, now());
    marks.probes![agent] = { ...claim, expires: 0, next: now() + cooldownMs };
    if (result.available && now() < claim.expires) delete marks[agent];
    else if (result.limit) marks[agent] = { at: new Date(now()).toISOString(), until: result.limit.until.toISOString(), reason: result.limit.line.slice(0, 300), generation: randomUUID() };
    save(marks);
    return !outOfQuota(agent, now());
  });
}

// Runs mark it at the same time: each read-and-write holds a lock file, so one never drops the other's mark.
export function markOutOfQuota(agent: Agent, reason: string, until: Date) {
  locked(() => {
    const marks = load();
    marks[agent] = { until: until.toISOString(), reason: reason.slice(0, 300), at: new Date().toISOString(), generation: randomUUID() };
    save(marks);
  });
}

// The agents' own words when they stop for quota (Claude Code, Codex), as a line of their own: a warning such as "used
// 93% of your weekly limit" is not one, nor the same words inside other output (a grep hit, a test file).
const LIMIT = /^[\s⎿■•●│>*-]*(?:error:\s*)?(?:claude\s+)?(?:usage limit reached|you(?:'|’)ve hit your (?:\w+ )?(?:usage )?limit|you(?:'|’)re out of (?:extra )?usage|\d+-hour limit reached|weekly limit reached)\b/i;
// A model that is busy for a while (not out of quota): the turn ends with this and the agent sits at its prompt.
const CAPACITY = /\b(?:at capacity|overloaded|server_overloaded|high demand|temporarily unavailable|service unavailable|529)\b/i;
// The agent's latest output only; what it found is checked by a reader, since a line may quote such an error.
export function capacityIn(text: string) {
  return text.split(/\r?\n/).filter(line => line.trim()).slice(-8).findLast(line => CAPACITY.test(line))?.trim();
}
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
// When it says it resets, read from its own line and the next: "resets 9pm", "reset at 5:30 PM", "resets Oct 9, 9pm",
// "try again at Oct 9th, 2026 9:05 PM", "try again in 4 days 2 hours", in the time zone it names ("(Asia/Singapore)",
// "(UTC)"), else this machine's. Only the last lines count: the message is the agent's latest output.
export function quotaLimitIn(text: string, now = new Date()): { until: Date; line: string } | undefined {
  const lines = text.split(/\r?\n/).filter(line => line.trim()).slice(-8);
  const index = lines.findLastIndex(line => LIMIT.test(line));
  if (index < 0) return undefined;
  const line = lines[index].trim(), near = lines.slice(index, index + 2).join(" ");
  const after = near.match(/try again in\s+((?:\d+\s*(?:days?|hours?|hrs?|minutes?|mins?)[\s,]*(?:and\s+)?)+)/i);
  if (after) {
    const unit = { d: 86_400_000, h: 3_600_000, m: 60_000 } as Record<string, number>;
    const span = [...after[1].matchAll(/(\d+)\s*([dhm])/gi)].reduce((sum, [, n, u]) => sum + Number(n) * unit[u.toLowerCase()], 0);
    return { until: new Date(now.getTime() + span), line };
  }
  const time = near.match(/(?:resets?|reset at|try again at)\s+(?:on\s+)?(?:([A-Z][a-z]{2})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4}),?\s+)?(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z_+-]+)*)\))?/i);
  if (!time) return { until: new Date(now.getTime() + 60 * 60_000), line }; // no time given: try again in an hour
  let zone = time[7] ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); } catch { zone = Intl.DateTimeFormat().resolvedOptions().timeZone; }
  // The zone's wall clock at an instant, and its offset from UTC then: the reset is that wall time turned into an instant,
  // with the offset of that day (daylight saving may differ from today's).
  const wallAt = (instant: number) => Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
    .formatToParts(new Date(instant)).filter(part => part.type !== "literal").map(part => [part.type, Number(part.value)]));
  const offsetAt = (instant: number) => { const w = wallAt(instant); return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute) - Math.floor(instant / 60_000) * 60_000; };
  const today = wallAt(now.getTime());
  const month = time[1] ? MONTHS.indexOf(time[1].toLowerCase()) : -1;
  const hour = Number(time[4]) % 12 + (time[6].toLowerCase() === "pm" ? 12 : 0), minute = Number(time[5] ?? 0);
  const at = (year: number, monthIndex: number, day: number) => {
    const wall = Date.UTC(year, monthIndex, day, hour, minute), guess = wall - offsetAt(now.getTime());
    return wall - offsetAt(guess);
  };
  let until: number;
  if (month >= 0) {
    until = at(time[3] ? Number(time[3]) : today.year, month, Number(time[2]));
    // "Jan 2" read in late December is next year's.
    if (!time[3] && until < now.getTime() - 180 * 86_400_000) until = at(today.year + 1, month, Number(time[2]));
  } else {
    until = at(today.year, today.month - 1, today.day);
    // A time read a while after the message: one passed within the last hours has reset already; else it is tomorrow's.
    if (until <= now.getTime() - 6 * 3_600_000) until += 86_400_000;
  }
  return { until: new Date(until), line };
}
