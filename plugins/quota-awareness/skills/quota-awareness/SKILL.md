---
name: quota-awareness
description: Use automatically for substantive multi-stage or time-consuming work such as coding, research, or creating deliverables, when resuming a checkpoint, or when asked about current quota.
---

# 额度感知任务

## 按额度安排工作

开始多阶段或明显耗时的任务前，调用 `check_work_budget`，按下一步的实际成本传入 `effort`。把长任务拆成可独立验收的小步，每次准备开展耗时的新步骤前重新检查。

- `continue` 时完成一个可验收的步骤，保留产物与接续点。
- `short` 时只做可随时收尾的低成本动作。没有合适动作就进入收尾。
- `checkpoint` 时完成安全收尾，保留工作区已有产物和用户改动，用 `save_work_checkpoint` 记录目标、已完成项、产物路径、验证结果和下一步，然后暂停。尚未开始执行时，也保存下一步和接续信息。
- `unavailable` 时暂缓耗时操作，在有既有进展时保存检查点。简短回复和安全收尾照常进行。

暂停时简短交代进展、下一步和保存工具返回的检查点 ID。继续时使用该 ID 调用 `load_work_checkpoint`，核对实际工作区状态，重新检查额度，再从记录的下一步继续。仅在用户明确询问额度时调用 `read_codex_quota` 并列出实际返回的窗口、剩余量、重置时间和采集时间。普通问答和闲聊无需执行额度判断。

## 管理已登记任务

使用项目的 `quota-awareness` CLI。先运行 `quota-awareness status` 检查已有任务，避免为同一个 Git 项目重复登记。

## 分步执行

1. 从用户目标和仓库现状拟定 JSON 计划。写明工作时区与用户允许的时段，给每一步加唯一 ID、目标、成本档、产物路径、验收 argv 和可保存的边界。
2. 将大步骤切成能单独验收的小步骤，用 `dependsOn` 保证执行顺序。适合低额时执行的短步骤用 `cost: "low"`。每一步都应该产生可继续使用的东西。
3. 执行 `quota-awareness run <计划路径> --cwd <Git 项目路径>`。提交时使用用户允许的验收命令。任务会在独立 worktree 执行。
4. 执行 `quota-awareness status <任务 ID>` 获取检查点和下一步。用户可用 `pause`、`resume` 或 `cancel` 控制对应任务。遇到待核对回合，检查其记录后再继续。

## 原生 Work 或 Computer Use 交接

当现有聊天由云端编排时，把任务状态作为人工或同聊天计划任务可以读取的交接。通过任务 ID 和报告核对进度。需要处理 GUI 时，记录应用、文档或页面、最后可确认的动作、预期界面状态、产物路径及下一步。恢复先观察当前界面，外部动作以目标系统的可见记录为准。此交接流程需要目标聊天实际能访问该项目和报告。
