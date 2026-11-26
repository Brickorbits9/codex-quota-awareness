# Codex 额度感知插件

项目目标是在 Codex 额度下降时收尾并保存可验收的产物，等额度恢复且进入允许时段后，从原线程的检查点继续做。当前仓库实现了 P0 探针。项目范围与 P1–P4 开发顺序见[原架构与开发计划](docs/额度感知插件_架构与开发计划.md)。

## 运行 P0 探针

需要 Node.js 24 或更新版本，以及 `codex-cli 0.172.0-alpha.2`。这个版本已验证能生成本项目使用的协议类型。实测命令使用 Codex 已有的 ChatGPT 登录。

```sh
node --version
codex --version
codex login status
npm ci
npm run protocol
npm run typecheck
npm test
```

如果当前 Codex 版本不同，可以在项目内单独安装探针使用的版本，再运行上面的 npm 命令。

```sh
npm install --prefix "$PWD/.local-codex" --no-audit --no-fund @openai/codex@0.172.0-alpha.2
export QUOTA_CODEX_BIN="$PWD/.local-codex/node_modules/.bin/codex"
"$QUOTA_CODEX_BIN" login status
```

| 命令 | 验证内容 |
| --- | --- |
| `npm run quota -- limits` | 读取当前账户的额度桶，输出窗口时长、已用和剩余百分比、重置时间与采集时间。 |
| `npm run quota -- watch --seconds 60` | 监听滚动额度通知，记录每个桶的最新通知。结束时补查完整快照。 |
| `npm run quota -- probe` | 用当前默认模型发起一次短回合。等首个 App Server 进程退出后，启动新进程，恢复同一线程并验证持久化回合里的回复。 |

可以用 `--cwd <目录>` 指定试验目录，用 `probe --model <模型>` 指定要验证的模型。探针的回合使用只读沙箱，手动运行会消耗少量额度。后端明确拒绝普通用量、相关额度窗口余量不超过 8%，或读取不到有效额度时，探针会在发起回合前结束。输出保留诊断所需的账户类型和套餐，不含邮箱、账户 ID 或凭据。

额度窗口按接口实际返回的时长记录。用量页对照时，300 分钟和 10080 分钟分别是 5 小时和 7 天。快照里的 `null` 代表接口未提供该值。滚动通知可能只带部分字段，探针把它与补查结果分开保留。相关接口见 [Codex App Server 文档](https://learn.chatgpt.com/docs/app-server)。

## 开发进度

- **P0 模拟验收已通过。** 用独立进程模拟 stdio 消息流和线程历史，覆盖额度窗口、滚动通知、回合完成通知早于请求回应、重启后读回历史、低额度和连接中断。
- **P0 真实账户验收待完成。** 2026-11-26 在 Codex Linux 工作区可以生成协议类型，但 App Server 无法打开只读挂载下的 SQLite 状态目录。改用临时 SQLite 目录后，启动仍遇到其他只读路径。未发起真实回合。
- **Mac 上的验收记录。** 先用 `limits` 对照账户用量页，记录可读的桶与窗口。再用 `probe` 确认 `resumedSameThread` 与 `verifiedPersistedReply` 均为 `true`，并记录实际模型与版本。如果 `notifications.count` 为 0，用 `watch` 在另一个已登录客户端完成一次短回合时观察通知，分别记录通知和补查结果。
- **P1 入口。** 接着实现 `run/status`，针对单个 Git 项目建立独立 worktree，用 SQLite 落盘步骤和检查点。用两步小任务验证第一步退出后仍可查询产物、验证结果和下一步。
