import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkProjectDoc } from "../scripts/check-project-docs";

const templates = resolve(import.meta.dir, "../templates");
// Fill every placeholder the way a worker would, keeping the template's structure.
const fill = (name: string) => readFileSync(join(templates, name), "utf8").replace(/\{\{模块英文名\}\}/g, "example")
  .replace(/\{\{YYYY-MM-DD\}\}/g, "2026-09-29").replace(/href="\{\{[^}]*\}\}"/g, 'href="iterations/spec.md"').replace(/\{\{[^}]*\}\}/g, "已核实的内容");
const design = () => fill("project-design.html"), spec = () => fill("project-functional-spec.html");

function project(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "project-docs-"));
  mkdirSync(join(dir, "docs", "iterations"), { recursive: true });
  cpSync(join(templates, "assets"), join(dir, "docs", "assets"), { recursive: true });
  writeFileSync(join(dir, "docs", "iterations", "spec.md"), "# spec\n");
  writeFileSync(join(dir, "CHANGELOG.md"), "# changes\n");
  for (const [name, html] of Object.entries(files)) writeFileSync(join(dir, "docs", name), html);
  return (name: string) => join(dir, "docs", name);
}
const errors = (name: "design.html" | "functional-spec.html", html: string) =>
  checkProjectDoc(project({ "design.html": design(), "functional-spec.html": spec(), [name]: html })(name)).join("\n");

test("filled-in templates pass, and each links to the other", () => {
  const path = project({ "design.html": design(), "functional-spec.html": spec() });
  expect(checkProjectDoc(path("design.html"))).toEqual([]);
  expect(checkProjectDoc(path("functional-spec.html"))).toEqual([]);
});

test("unfilled templates are rejected for their placeholders", () => {
  expect(errors("design.html", readFileSync(join(templates, "project-design.html"), "utf8"))).toContain("placeholder");
  expect(errors("functional-spec.html", readFileSync(join(templates, "project-functional-spec.html"), "utf8"))).toContain("placeholder");
});

test("the functional spec needs its sections and valid feature statuses", () => {
  expect(errors("functional-spec.html", spec().replace('<section id="known-issues">', '<section id="issues">'))).toContain("missing section known-issues");
  expect(errors("functional-spec.html", spec().replace('data-status="planned"', 'data-status="done"'))).toContain('invalid data-status "done"');
  expect(errors("functional-spec.html", spec().replace(/<tr data-status="planned">/, "<tr>"))).toContain("features section has no data-status rows");
  expect(errors("functional-spec.html", spec().replace('content="functional-spec"', 'content="notes"'))).toContain("doc-type");
});

test("the design doc needs an architecture and a sequence diagram overall and in every module", () => {
  expect(errors("design.html", design().replace('<section id="decisions">', '<section id="choices">'))).toContain("missing section decisions");
  expect(errors("design.html", design().replace(/(<section id="flows">[\s\S]*?)<pre class="mermaid">\s*sequenceDiagram[\s\S]*?<\/pre>/, "$1"))).toContain("flows section needs a sequence diagram");
  expect(errors("design.html", design().replace(/(<section id="architecture">[\s\S]*?)<pre class="mermaid">[\s\S]*?<\/pre>/, "$1"))).toContain("architecture section needs an architecture diagram");
  expect(errors("design.html", design().replace(/(<article class="module" id="module-example">[\s\S]*?)<pre class="mermaid">\s*sequenceDiagram[\s\S]*?<\/pre>/, "$1"))).toContain("module module-example needs a sequence diagram");
  expect(errors("design.html", design().replace(/<article class="module"[\s\S]*?<\/article>/, ""))).toContain("modules section has no module");
  expect(errors("design.html", design().replace(/<pre class="mermaid">[\s\S]*?<\/pre>/, '<pre class="mermaid">  </pre>'))).toContain("empty mermaid diagram");
});

test("links, assets and the updated date are checked in both docs", () => {
  expect(errors("design.html", design().replace('href="#module-example"', 'href="#module-missing"'))).toContain("broken in-page link #module-missing");
  expect(errors("design.html", design().replace('href="assets/project-docs.css"', 'href="assets/missing.css"'))).toContain("broken local link assets/missing.css");
  expect(errors("functional-spec.html", spec().replace('href="../CHANGELOG.md"', 'href="../MISSING.md"'))).toContain("broken local link ../MISSING.md");
  expect(errors("functional-spec.html", spec().replace(/content="2026-09-29"/, 'content="soon"'))).toContain("meta updated");
});

test("a link with a stray % is reported as a finding, not a crash", () => {
  expect(errors("functional-spec.html", spec().replace('href="../CHANGELOG.md"', 'href="../100%.md"'))).toContain("malformed local link ../100%.md");
});
