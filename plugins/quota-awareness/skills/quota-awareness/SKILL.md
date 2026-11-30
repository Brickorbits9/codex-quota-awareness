---
name: quota-awareness
description: Use when a user asks to read their current Codex quota, run quota-aware development, or resume and control a tracked quota-awareness task.
---

# 额度感知任务

## 查询当前额度

调用额度感知 MCP 提供的额度查询工具，使用返回的采集时间、用量窗口、剩余百分比和重置时间回答。缺失的窗口或字段保持未知。该工具读取当前 MCP 服务所连接的 Codex 登录账户额度。

## 管理已登记任务

使用项目的 `quota-awareness` CLI。先运行 `quota-awareness status` 检查已有任务，避免为同一个 Git 项目重复登记。

## 分步执行

1. 从用户目标和仓库现状拟定 JSON 计划。写明工作时区与用户允许的时段，给每一步加唯一 ID、目标、成本档、产物路径、验收 argv 和可保存的边界。
2. 将大步骤切成能单独验收的小步骤，用 `dependsOn` 保证执行顺序。适合低额时执行的短步骤用 `cost: "low"`。每一步都应该产生可继续使用的东西。
3. 执行 `quota-awareness run <计划路径> --cwd <Git 项目路径>`。提交时使用用户允许的验收命令。任务会在独立 worktree 执行。
4. 执行 `quota-awareness status <任务 ID>` 获取检查点和下一步。用户可用 `pause`、`resume` 或 `cancel` 控制对应任务。遇到待核对回合，检查其记录后再继续。

## 原生 Work 或 Computer Use 交接

当现有聊天由云端编排时，把任务状态作为人工或同聊天计划任务可以读取的交接。通过任务 ID 和报告核对进度。需要处理 GUI 时，记录应用、文档或页面、最后可确认的动作、预期界面状态、产物路径及下一步。恢复先观察当前界面，外部动作以目标系统的可见记录为准。此交接流程需要目标聊天实际能访问该项目和报告。
