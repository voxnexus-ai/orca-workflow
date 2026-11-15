#!/usr/bin/env bun
// Mechanical checks for a project's two HTML docs, told apart by <meta name="doc-type">:
// the functional spec (fixed sections, feature status markers) and the design doc (fixed
// sections, plus an architecture diagram and a sequence diagram for the overall design and
// for every module). Both: filled placeholders, working links and a valid updated date.
// Content quality is left to the independent docs reviewer.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const SECTIONS: Record<string, string[]> = {
  "functional-spec": ["overview", "features", "known-issues", "iterations"],
  design: ["overview", "architecture", "flows", "data", "interfaces", "modules", "decisions", "limits", "glossary"],
};
const STATUSES = new Set(["shipped", "in-progress", "planned"]);

const section = (html: string, id: string) => html.match(new RegExp(`<section[^>]*\\bid="${id}"[\\s\\S]*?</section>`))?.[0] ?? "";
// Mermaid blocks in a fragment: a sequence diagram starts with "sequenceDiagram", anything else draws structure.
function diagrams(fragment: string) {
  const kinds = [...fragment.matchAll(/<pre class="mermaid">([\s\S]*?)<\/pre>/g)].map(([, body]) => body.trim().split(/\s/)[0]);
  return { architecture: kinds.some(kind => kind && kind !== "sequenceDiagram"), sequence: kinds.includes("sequenceDiagram") };
}

export function checkProjectDoc(path: string): string[] {
  if (!existsSync(path)) return [`document not found: ${path}`];
  const html = readFileSync(path, "utf8");
  const errors: string[] = [];
  const type = html.match(/<meta name="doc-type" content="([^"]*)">/)?.[1] ?? "";
  if (!SECTIONS[type]) errors.push('meta doc-type must be <meta name="doc-type" content="functional-spec"> or content="design"');
  for (const id of SECTIONS[type] ?? []) if (!section(html, id)) errors.push(`missing section ${id}`);
  for (const placeholder of new Set(html.match(/\{\{[^}]*\}\}/g) ?? [])) errors.push(`unfilled placeholder ${placeholder}`);
  if (!/<meta name="updated" content="\d{4}-\d{2}-\d{2}">/.test(html)) errors.push('meta updated must be <meta name="updated" content="YYYY-MM-DD">');
  for (const [, status] of html.matchAll(/data-status="([^"]*)"/g)) if (!STATUSES.has(status)) errors.push(`invalid data-status "${status}" (use shipped, in-progress or planned)`);
  for (const [, body] of html.matchAll(/<pre class="mermaid">([\s\S]*?)<\/pre>/g)) if (!body.trim()) errors.push("empty mermaid diagram");

  if (type === "functional-spec" && section(html, "features") && !/data-status="/.test(section(html, "features"))) errors.push("features section has no data-status rows");
  if (type === "design") {
    if (section(html, "architecture") && !diagrams(section(html, "architecture")).architecture) errors.push("architecture section needs an architecture diagram (flowchart)");
    if (section(html, "flows") && !diagrams(section(html, "flows")).sequence) errors.push("flows section needs a sequence diagram");
    const modules = [...section(html, "modules").matchAll(/<article class="module" id="([^"]+)">([\s\S]*?)<\/article>/g)];
    if (section(html, "modules") && !modules.length) errors.push('modules section has no module (<article class="module" id="module-name">)');
    for (const [, id, body] of modules) {
      const found = diagrams(body);
      if (!found.architecture) errors.push(`module ${id} needs an architecture diagram (flowchart)`);
      if (!found.sequence) errors.push(`module ${id} needs a sequence diagram`);
    }
  }

  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => id));
  for (const [, anchor] of html.matchAll(/\bhref="#([^"]+)"/g)) if (!ids.has(anchor)) errors.push(`broken in-page link #${anchor}`);
  for (const [, target] of html.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
    if (/^(?:[a-z]+:|#|\/\/)/i.test(target)) continue;
    let local: string;
    try { local = decodeURI(target.split(/[?#]/)[0]); } catch { errors.push(`malformed local link ${target} (a stray %; write it as %25)`); continue; }
    if (local && !existsSync(resolve(dirname(path), local))) errors.push(`broken local link ${target}`);
  }
  return errors;
}

if (import.meta.main) {
  const paths = process.argv.slice(2);
  if (!paths.length) { console.error("usage: check-project-docs.ts docs/functional-spec.html docs/design.html"); process.exit(2); }
  const results = paths.map(path => ({ path, errors: checkProjectDoc(resolve(path)) }));
  console.log(JSON.stringify({ ok: results.every(r => !r.errors.length), results }, null, 2));
  process.exit(results.every(r => !r.errors.length) ? 0 : 1);
}
