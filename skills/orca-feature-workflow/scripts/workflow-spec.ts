// The accepted Spec may gain one thing after approval: a status section the docs stage appends (what was delivered,
// behaviour recorded during implementation). Everything that checks the Spec is still the approved one asks this.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";

// The accepted text kept byte for byte at the start, then only a section of its own (on new lines, headed final status or
// a note added during implementation) that defines no requirement or acceptance item. Existing IDs may be referenced in delivery notes.
// It records what was delivered; it cannot change what was asked (the docs review reads the meaning against the original).
export function statusAppendix(accepted: Buffer, current: Buffer) {
  if (current.length <= accepted.length || !current.subarray(0, accepted.length).equals(accepted)) return false;
  const added = current.subarray(accepted.length).toString("utf8");
  if (!(accepted.length === 0 || [0x0a, 0x0d].includes(accepted[accepted.length - 1]) || /^[\r\n]/.test(added))) return false;
  // Any line ending counts (a lone carriage return renders as a new line too).
  const lines = added.split(/\r\n|\r|\n/);
  const first = lines.find(line => line.trim());
  if (!first || !/^#{1,6}\s*(?:最终状态|实现中补记|final status|added during implementation)/i.test(first.trim())) return false;
  // One section: after its heading only deeper subheadings, never another section beside or above it.
  const level = first.trim().match(/^#+/)![0].length;
  if (lines.slice(lines.indexOf(first) + 1).some(line => { const heading = line.trim().match(/^(#{1,6})\s/); return !!heading && heading[1].length <= level; })) return false;
  // This is a structural guard, not a language classifier: docs review owns whether a note
  // changes the meaning of an existing requirement. Normalise rendering variants before
  // checking IDs anywhere, so moving a new ID into prose/markup cannot evade the guard.
  const normal = (s: string) => s.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/[‐‑–—－]/g, "-").replace(/<[^>]*>|[*_`]/g, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  const ids = (s: string) => [...normal(s).matchAll(/(?:REQ|AC)-\d+/gi)].map(m => m[0].toUpperCase());
  const known = new Set(ids(accepted.toString("utf8")));
  if (ids(added).some(id => !known.has(id))) return false;
  // Headings, table rows and ID-colon entries declare items, rather than annotate delivery.
  // Plain prose/bullets can refer to existing IDs, including at the start of the line.
  return !lines.some(line => {
    const text = normal(line).replace(/^\s*(?:[-+>•]\s*|\d+[.)]\s*|\[[ x]\]\s*)*/, "");
    if (!ids(text).length) return false;
    return /^\s*(?:>\s*)*(?:#{1,6}\s*|\|)/.test(text) ||
      /^\s*(?:[-+>•]\s*|\d+[.)]\s*|\[[ x]\]\s*)*\[?(?:REQ|AC)-\d+\]?[ \t]*:/i.test(text);
  });
}

// The copy of the accepted Spec the Run keeps (named by its recorded digest).
export const acceptedSpecCopy = (runDir: string, entry: { path: string; sha256: string }) =>
  resolve(runDir, "accepted", `spec-${entry.sha256.slice(0, 16)}${extname(entry.path)}`);

// The accepted Spec's text when the file is it with a status section appended, else undefined. Taken from the kept copy
// (only if its digest is the recorded one); a Run from before copies were kept finds it as the part of the file, up to a
// line end, whose digest is the recorded one, and the copy is kept from then on.
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
export function acceptedTextBeforeStatus(runDir: string, entry: { path: string; sha256: string }): Buffer | undefined {
  if (!existsSync(entry.path)) return undefined;
  const current = readFileSync(entry.path), copy = acceptedSpecCopy(runDir, entry);
  if (existsSync(copy)) { const kept = readFileSync(copy); return digest(kept) === entry.sha256 && statusAppendix(kept, current) ? kept : undefined; }
  // Each line end: the accepted text may end with it, or just before it (one without a final newline).
  const ends = [...current.keys()].filter(i => current[i] === 0x0a || current[i] === 0x0d).flatMap(i => [i, i + 1]);
  for (const end of ends) {
    const accepted = current.subarray(0, end);
    if (digest(accepted) !== entry.sha256) continue;
    if (!statusAppendix(accepted, current)) return undefined;
    mkdirSync(dirname(copy), { recursive: true }); writeFileSync(copy, accepted);
    return accepted;
  }
  return undefined;
}
export const specWithStatus = (runDir: string, entry: { path: string; sha256: string }) => acceptedTextBeforeStatus(runDir, entry) !== undefined;

// The status section is the docs stage's: it counts only once the docs stage has begun for the Spec as now accepted
// (after a requirement change the new Spec has its own round), never before.
export const docsBegunFor = (history: Array<{ at?: string; to: string }>, spec?: { recorded_at?: string }) =>
  history.some(entry => entry.to === "docs_update" && (!spec?.recorded_at || String(entry.at ?? "") > spec.recorded_at));
