---
name: quota-awareness
description: Use for explicitly long-running work, an explicit quota request, or resuming a saved quota checkpoint. Skip ordinary conversations, short work, and single short deliverables.
---

# 额度感知任务

## 按额度安排工作

普通对话、短任务、单个交付物、简单修改和用户明确关闭监管时，不调用额度工具。仅明确需要长时间持续执行的任务或用户主动要求监管时，在开始时检查一次；遵守返回的 recheckAt，不在每个步骤前检查。若任务可立即完成，直接交付。

- continue：正常工作，优先产出。
- short：仅建议拆分工作，不自动暂停或保存检查点。
- checkpoint：可信实时额度触及用户阈值。安全收尾，保存真实进度、产物、验证与接续动作一次，再暂停。
- rate_limited：服务端明确限制用量。保存真实进度一次，再暂停。缺少真实重置时间时保持 resumeAfter 为空。
- unavailable：正常继续；到达复查时间后且仍有大量工作时再查。不得因读取失败暂停。
- disabled：按任务原有流程继续，跳过自动额度检查。

用户要求暂停或保存时，也可记录已有进度一次。暂停后报告检查点 ID。恢复时读取原记录、核对产物，并在监管开启时检查一次额度。只有用户明确要求额度诊断才调用 read_codex_quota。只有客户端支持同会话定时接续且用户已授权时，才用 resumeAfter 安排恢复。Work 检查点本身只保存记录。已登记的本地任务由调度器按计划续做。

## 管理已登记任务

使用项目的 `quota-awareness` CLI。先运行 `quota-awareness status` 检查已有任务，避免为同一个 Git 项目重复登记。

## 分步执行

1. 从用户目标和仓库现状拟定 JSON 计划。写明工作时区与用户允许的时段，给每一步加唯一 ID、目标、成本档、产物路径、验收 argv 和可保存的边界。
2. 将大步骤切成能单独验收的小步骤，用 `dependsOn` 保证执行顺序。适合低额时执行的短步骤用 `cost: "low"`。每一步都应该产生可继续使用的东西。
3. 执行 `quota-awareness run <计划路径> --cwd <Git 项目路径>`。提交时使用用户允许的验收命令。任务会在独立 worktree 执行。
4. 执行 `quota-awareness status <任务 ID>` 获取检查点和下一步。用户可用 `pause`、`resume` 或 `cancel` 控制对应任务。遇到待核对回合，检查其记录后再继续。

## 原生 Work 或 Computer Use 交接

当现有聊天由云端编排时，保存可供同一聊天接续时读取的任务状态。通过任务 ID 和报告核对进度。需要处理 GUI 时，记录应用、文档或页面、最后可确认的动作、预期界面状态、产物路径及下一步。恢复先观察当前界面，外部动作以目标系统的可见记录为准。此交接流程需要目标聊天实际能访问该项目和报告。
