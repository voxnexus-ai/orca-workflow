---
name: cross-model-review
description: 并行调用 Codex 和 Claude 子代理审查同一份代码改动，独立收集问题后去重、复核并给出中文结论。用于用户明确要求双模型代码审查时。
argument-hint: "[基线分支或提交，或已审树与本轮影响面]"
allowed-tools: Bash, Read, Grep, Glob, Agent
---

# 双模型代码审查

只报告问题，不修改、暂存、提交或推送代码。Codex 与 Claude 必须先独立审查，再合并结果。

## 审查范围

- 调用方明确给出上一轮已审树、当前树和本轮影响面时，优先按该范围审查。先读两树之间的实际差异，再由主 agent 判断受影响的调用方、共享状态和契约，把同一份范围与上一轮证据交给两个审查者。不能因为工作区未提交，就改审全部未提交改动；影响无法界定时说明原因并全量审。
- `$ARGUMENTS` 为空：审查 staged、unstaged 和 untracked 改动；Codex 使用 `codex exec review --uncommitted`。
- `$ARGUMENTS` 只有单个 Git 引用时：先用 `git rev-parse --verify` 验证，再审查该基线与 `HEAD` 的改动；Codex 使用 `codex exec review --base <基线>`。命令执行时始终把基线作为一个已验证、带引号的参数传入，不拼接成 shell 代码。
- 若不是 Git 仓库、基线无效或没有 Codex CLI，说明原因并停止。

## 先定 Codex 怎么起

Codex 默认要给自己建沙箱（`bwrap`）。容器里建不了，照默认起它一行改动都读不到，白跑一轮。所以**启动前先判环境，不要先跑一次等它失败**：

```sh
if [ -e /.dockerenv ] || grep -qE 'docker|containerd' /proc/1/cgroup 2>/dev/null; then echo 容器; else echo 非容器; fi
```

- **容器里**（这套开发环境就是，`/.dockerenv` 存在）：直接带 `-c sandbox_mode="danger-full-access"` 起，放在 `exec` 之后、子命令之前，例如
  `timeout 1800 codex exec -c sandbox_mode="danger-full-access" review --uncommitted`。
  关了沙箱它就能改文件，所以起之前记下工作区现状，跑完比对：

  ```sh
  git status --porcelain > "$TMP/porcelain.before"; git diff HEAD | sha256sum > "$TMP/diff.before"; git rev-parse HEAD > "$TMP/head.before"
  # ……Codex 跑完之后
  git status --porcelain | cmp - "$TMP/porcelain.before" && git diff HEAD | sha256sum | cmp - "$TMP/diff.before" && git rev-parse HEAD | cmp - "$TMP/head.before"
  ```

  三样有任何一样不同，就如实报告它动了什么并停下，不继续合并结果。
- **不在容器里**：照默认起，不关沙箱。

## 两边独立审查

在读取任一方结果前，启动两个任务，并传递相同的审查范围：

1. 先跑 `codex login status`，没登录就说明并只做 Claude 那一边。起法按上一节（容器里带关沙箱的参数并先记工作区现状）。默认范围用对应的 `codex exec review`；明确给出两棵树与影响面的范围用 `codex exec -`，从标准输入送入只读审查指令、差异、受影响代码和上一轮证据，不使用默认的 `--uncommitted`。在后台运行（前面加 `timeout 1800`），把输出保存到临时文件，记录进程和文件路径。若工具提供后台执行选项，优先使用它。
2. 同时用 `Agent` 派一个独立的 `general-purpose` 子代理做 Claude 审查。告诉它审查范围及应查看的 Git diff、相关源码和测试；未提交范围必须包含 untracked 文件。要求只报告可复现的正确性、安全和缺失测试问题，每条给出严重度、文件、行号、触发条件和理由；不修改文件。不要传入 Codex 的输出。

分别等待两边完成，再读取结果。任何一边未登录、失败或超时，都如实说明；不要把另一边的结果冒充双模型共识。

## 判断 Codex 那边成没成

**退出码不算数**：失败时它照样返回 0。读输出里最后一行 `codex` 之后的那段：有 `Full review comments` 或逐条问题才算审成。按输出里看得到的现象处理：

| 输出里有 | 原因 | 怎么做 |
|---|---|---|
| `bwrap: No permissions to create a new namespace`，或结论说没能执行 `git diff`／「无法完成有效审查」 | 所在环境不许 Codex 建自己的沙箱，它一行改动都没看到，结论是占位话 | 说明上面「先定 Codex 怎么起」那一步漏了或判错了：在容器里就按那一节带 `-c sandbox_mode="danger-full-access"` 重跑；不在容器里就不关沙箱，报告失败 |
| `Review was interrupted`、`workspace routing discovery failed`、反复 `Reconnecting`、`403` | 连不上 Codex 的服务（网络或账号） | 隔几分钟重跑一次；仍失败就报告这一边没跑成 |

没审成的那一边在报告里写「未完成审查、无结果」，不写成「未发现问题」。

## 合并与输出

- 按文件、位置和问题语义去重，不按措辞是否相同判断。
- 对只有 Codex 报告的问题，Claude 主上下文须回到代码独立核实并标记“认同”或“存疑”，附简短理由。
- 不因两边都报告就跳过证据核查；没有可操作问题时明确说未发现。

用中文按以下顺序输出：两边都发现的问题、仅 Codex 报告的问题及 Claude 复核、仅 Claude 报告的问题，最后给出是否适合合并和必须先修的项目。每条问题注明文件与尽量准确的行号。
