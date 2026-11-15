# 独立测试验收：{{迭代标题}}

本模板仅供已经派发、尚未结算的旧 Run TR Task 使用；新 Run 不再创建独立测试验收阶段。旧 `test_acceptance` 产物须为 JSON；文件扩展名不影响内容格式。`reviewed_tree` 是本次实际审查的交付版本，可用 `workflowctl tree-sha --run-dir DIR` 取得。AC（验收标准）逐条分析及 Mock／测试环境替代核查可另写 Markdown 说明，不能代替 JSON 结论。

```json
{
  "outcome": "supplement",
  "reviewed_tree": "当前交付版本的真实摘要",
  "summary": "哪些验收标准已经成立，哪些具体证据仍缺失",
  "gaps": [
    {
      "id": "AC-01-scenario",
      "kind": "scenario",
      "description": "AC-01 的真实链路场景尚无可复核结果",
      "required_evidence": "该场景的实际执行记录、断言和原始日志"
    }
  ]
}
```

`outcome` 只能是 `pass`、`supplement` 或 `external_block`。`pass` 的 `gaps` 通常为空；`supplement` 必须列出至少一个具体缺口。每个缺口的 `id` 在报告内唯一且非空；`kind` 只能是 `material`（材料）、`unit_test`（单测）、`scenario`（场景）、`product`（产品修复），并写清 `description` 和 `required_evidence`。旧任务的具体缺口在结算后交当前 QA 补测、修复并复测，不再派发新 TR 或 TR_Recovery；`external_block` 说明依赖用户或环境的阻断。关键 AC 未验证不能给 `pass`；仅低级问题可在说明中列出，不伪装成未解决的补验证缺口。

Markdown 说明建议按 AC 列：证据路径及摘要、测试版本、断言是否证明预期行为、真实环境要求、替代方式是否适用、结论与理由。复用证据写明原来源、原测试版本及当前适用性；本次实际执行、复用和缺失分别标记。
