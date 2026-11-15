import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptedSpecCopy, docsBegunFor, specWithStatus, statusAppendix } from "../scripts/workflow-spec";

test("the accepted Spec may only gain a status section of its own, defining no requirement", () => {
  const accepted = Buffer.from("# Spec\nREQ-1 做 X\nAC-1 输出 x\n");
  const ok = (text: string) => statusAppendix(accepted, Buffer.from(text));
  expect(ok("# Spec\nREQ-1 做 X\nAC-1 输出 x\n\n## 最终状态\n\n已交付；实现中补记：加了 --max，AC-1 的检查覆盖。\n")).toBe(true);
  expect(ok("# Spec\nREQ-1 做 X\nAC-1 输出 x\n## Final status\nshipped\n")).toBe(true);
  expect(ok("# Spec\nREQ-1 做 X\nAC-1 输出 x\n")).toBe(false); // nothing added: not this case
  expect(ok("# Spec\nREQ-1 做 X 和 Y\nAC-1 输出 x\n\n## 最终状态\n")).toBe(false); // the accepted text changed
  expect(ok("# Spec\nREQ-1 做 X\nAC-1 输出 x\n\n## 补充需求\n加一条\n")).toBe(false); // not a status section
  expect(ok("# Spec\nREQ-1 做 X\nAC-1 输出 x\n\n## 最终状态\n已交付\n### 实现中补记\n加了示例\n")).toBe(true); // deeper subheadings are part of it
  expect(ok("# Spec\nREQ-1 做 X\nAC-1 输出 x\n\n## 最终状态\n已交付\n## 新需求\n还要做 Y\n")).toBe(false); // another section beside it
  expect(ok("# Spec\nREQ-1 做 X\nAC-1 输出 x\n\n## 最终状态\r已交付\r## 新需求\rREQ-2 导出\r")).toBe(false); // lone carriage returns are line ends too
  for (const definition of ["REQ-2 新需求", "- AC-2 新验收", "1. REQ-2 x", "### REQ-2", "| AC-2 | x |", "`REQ-2` x", "- [ ] AC-2 x", "AC－2 全角"])
    expect(ok(`# Spec\nREQ-1 做 X\nAC-1 输出 x\n\n## 最终状态\n${definition}\n`), definition).toBe(false);
  // Without a trailing newline the section must start on a new line, not continue the last accepted line.
  const open = Buffer.from("REQ-1 做 X");
  expect(statusAppendix(open, Buffer.from("REQ-1 做 X 和 Y\n## 最终状态\n"))).toBe(false);
  expect(statusAppendix(open, Buffer.from("REQ-1 做 X\n## 最终状态\n"))).toBe(true);
});

test("a Spec file with its status section is still the accepted Spec, against the copy the Run kept", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-spec-"));
  const path = join(dir, "spec.md"); writeFileSync(path, "REQ-1\n\n## 最终状态\n已交付\n");
  const entry = { path, sha256: "0123456789abcdef0123" };
  expect(specWithStatus(dir, entry)).toBe(false); // no kept copy, and no part of the file has the recorded digest
  // A kept copy counts only when its digest is the recorded one.
  mkdirSync(join(dir, "accepted")); writeFileSync(acceptedSpecCopy(dir, entry), "REQ-1\n");
  expect(specWithStatus(dir, entry)).toBe(false);
  const kept = { path, sha256: require("node:crypto").createHash("sha256").update("REQ-1\n").digest("hex") };
  writeFileSync(acceptedSpecCopy(dir, kept), "REQ-1\n");
  expect(specWithStatus(dir, kept)).toBe(true);
  // A Run from before copies were kept: the accepted text is the part of the file with the recorded digest.
  const old = { path, sha256: require("node:crypto").createHash("sha256").update("REQ-1\n").digest("hex") };
  expect(specWithStatus(join(dir, "elsewhere"), old)).toBe(true);
  writeFileSync(path, "REQ-1 改过\n\n## 最终状态\n已交付\n");
  expect(specWithStatus(join(dir, "elsewhere"), old)).toBe(false);
});

test("the docs stage counts for the Spec as now accepted; an old Spec without a final newline is found too", () => {
  const history = [{ at: "2026-10-06T01:00:00.000Z", to: "docs_update" }];
  expect(docsBegunFor(history, { recorded_at: "2026-10-06T00:00:00.000Z" })).toBe(true);
  // A requirement change accepted a new Spec after that docs stage: its own round has not reached the docs stage yet.
  expect(docsBegunFor(history, { recorded_at: "2026-10-06T02:00:00.000Z" })).toBe(false);
  const dir = mkdtempSync(join(tmpdir(), "workflow-spec-noeol-"));
  const path = join(dir, "spec.md"); writeFileSync(path, "REQ-1\n## 最终状态\n已交付\n");
  const entry = { path, sha256: require("node:crypto").createHash("sha256").update("REQ-1").digest("hex") };
  expect(specWithStatus(dir, entry)).toBe(true);
});


test("status references to accepted IDs are not new definitions", () => {
  const accepted = Buffer.from("# Spec\n- REQ-04 下一轮生效\n- REQ-03 有效清单\n- AC-21 陌生人流程\n");
  const appended = "\n## 最终状态\n### 实现中补记\n- REQ-04「下一轮起用新的」的实际边界：旧轮结束后生效。\n- REQ-03「有效清单」按执行时读取。\n- AC-21 过程中补的实现（不改上面任何需求与验收）：记录已有验证与缺口。\n";
  expect(statusAppendix(accepted, Buffer.concat([accepted, Buffer.from(appended)]))).toBe(true);
  // Changing an approved definition never becomes a permissible appendix.
  expect(statusAppendix(accepted, Buffer.from(accepted.toString().replace("下一轮生效", "立即生效") + appended))).toBe(false);
});

test("appendices cannot introduce IDs hidden away from the start of a line or redeclare an item", () => {
  const accepted = Buffer.from("# Spec\nREQ-1 原需求\nAC-1 原验收\n");
  for (const definition of ["- REQ-2 新需求", "已实现 **AC-2** 新验收", "- **REQ**-2 拆开加粗", "- REQ<span>-2</span> 拆开标签", "<span>REQ-2</span> 新条款", "- \u200bREQ-2 隐藏行头", "- ＡＣ－２ 全角", "### REQ-1 新定义", "- ### REQ-1 新定义", "- [REQ-1](#req-1): 新定义", "| AC-1 | 新验收定义 |", "- **REQ-1**: 改写定义", "- AC-1：改写定义"])
    expect(statusAppendix(accepted, Buffer.from(accepted + "\n## 最终状态\n" + definition + "\n")), definition).toBe(false);
});
