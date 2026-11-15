// Shared behavior for a project's functional spec and design doc: builds the contents
// list from the sections, wraps tables for narrow screens, counts feature statuses,
// and draws Mermaid diagrams in the page's colors. Copy unchanged into docs/assets/.
// Loaded as a classic deferred script: browsers refuse module scripts from file:// pages.
(() => {

const toc = document.querySelector(".toc");
if (toc) {
  const top = document.createElement("ol");
  for (const section of document.querySelectorAll("main section[id]")) {
    const heading = section.querySelector("h2");
    if (!heading) continue;
    const item = document.createElement("li");
    item.innerHTML = `<a href="#${section.id}"></a>`;
    item.firstChild.textContent = heading.textContent;
    const modules = section.querySelectorAll("article.module[id]");
    if (modules.length) {
      const sub = document.createElement("ol");
      for (const module of modules) {
        const li = document.createElement("li");
        li.innerHTML = `<a href="#${module.id}"></a>`;
        li.firstChild.textContent = module.querySelector("h3")?.textContent ?? module.id;
        sub.append(li);
      }
      item.append(sub);
    }
    top.append(item);
  }
  toc.innerHTML = '<p class="toc-title">目录</p>';
  toc.append(top);
  const links = new Map([...toc.querySelectorAll("a")].map(a => [a.getAttribute("href").slice(1), a]));
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) {
      toc.querySelectorAll(".is-current").forEach(a => a.classList.remove("is-current"));
      links.get(entry.target.id)?.classList.add("is-current");
    }
  }, { rootMargin: "0px 0px -70% 0px" });
  document.querySelectorAll("main section[id], main article.module[id]").forEach(el => observer.observe(el));
}

for (const table of document.querySelectorAll("main table")) {
  if (table.parentElement.classList.contains("table-wrap")) continue;
  const wrap = document.createElement("div");
  wrap.className = "table-wrap";
  table.replaceWith(wrap);
  wrap.append(table);
}

const features = document.querySelector("#features");
if (features) {
  const count = status => features.querySelectorAll(`tr[data-status="${status}"]`).length;
  const summary = document.createElement("div");
  summary.className = "status-summary";
  summary.innerHTML = [["shipped", "已上线"], ["in-progress", "开发中"], ["planned", "规划"]]
    .map(([status, label]) => `<span class="${status}"><b>${count(status)}</b>${label}</span>`).join("");
  features.querySelector("h2")?.after(summary);
}

const css = getComputedStyle(document.documentElement);
const token = name => css.getPropertyValue(name).trim();
import("https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.esm.min.mjs").then(({ default: mermaid }) => {
mermaid.initialize({
  startOnLoad: false,
  theme: "base",
  themeVariables: {
    fontFamily: token("--sans"), fontSize: "14px",
    background: token("--surface"), primaryColor: token("--accent-soft"), primaryBorderColor: token("--accent"),
    primaryTextColor: token("--ink"), secondaryColor: token("--soft"), tertiaryColor: token("--surface"),
    lineColor: token("--muted"), textColor: token("--ink"), clusterBkg: token("--soft"), clusterBorder: token("--line"),
    actorBkg: token("--accent-soft"), actorBorder: token("--accent"), actorTextColor: token("--ink"), actorLineColor: token("--line"),
    signalColor: token("--ink"), signalTextColor: token("--ink"), labelBoxBkgColor: token("--soft"), labelBoxBorderColor: token("--line"),
    noteBkgColor: token("--warn-soft"), noteBorderColor: token("--warn"), noteTextColor: token("--ink"),
    activationBkgColor: token("--soft"), activationBorderColor: token("--accent"),
  },
  flowchart: { curve: "basis", padding: 14, nodeSpacing: 36, rankSpacing: 44 },
  sequence: { actorMargin: 40, messageMargin: 32, mirrorActors: false, boxMargin: 8 },
});
return mermaid.run({ querySelector: "pre.mermaid" });
}).catch(() => { /* offline: the diagram source stays readable as text */ });
})();
