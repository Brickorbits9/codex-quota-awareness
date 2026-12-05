# 项目审计

审计基线为本地 `codex/budget-aware-research` 的 `3d45b194`。开始时工作区无修改。刷新远端引用后，GitHub `main`、本地 `main` 和标签 `v0.7.0` 均为 `a1b9c16d`，本地开发分支领先一提交。公开 Release API 只返回 `v0.7.0`，状态为预览，附安装包、源码包和校验文件。桌面下的同名源码目录是独立检出，本次开发在当前工作区。基线 macOS Node.js 26.10.0 类型检查及 59 个工程测试通过。 [GitHub 预览版](https://github.com/Brickorbits9/codex-quota-awareness/releases/tag/v0.7.0)

| 能力 | 基线状态 | 检查位置与可核对的证据 |
| --- | --- | --- |
| App Server 读取额度 | 真实环境验证 | `src/app-server.ts`、`src/probe.ts`、`research/live-compat/readQuota.mjs`。macOS 上真实账户返回 300 和 10080 分钟窗口及未来重置时间。 |
| 额度策略与低开销监管 | 实现有缺陷 | `src/budget.ts`、`src/quota-policy.ts`、`test/hook.test.ts`。普通 Hook 零探测有夹具覆盖。旧实现缓存范围缺少登录归属校验，过期或异常窗口的组合可能误判，并将额度不可用和关闭监管混入继续。 |
| MCP 发现与权限 | 自动化验证 | `src/mcp.ts`、`src/mcp-cli.ts`、`test/mcp.test.ts`。stdio 工具和本机 HTTP 鉴权有测试。Work 中继在本轮连接探测返回 HTTP 429，原会话接续未完成验收。 |
| 插件注册与 Hooks | 部分实现 | `plugins/quota-awareness/` 和 `scripts/install.mjs`。安装器生成 CLI 入口和 Hook 命令。普通对话及托管线程 Hook 有夹具覆盖。实机 Hooks 信任、真实模型触发链仍需验收。 |
| Desktop 原生设置 | 平台验证受限 | `src/mcp.ts`、`ui/settings.html` 和 `test/settings-panel.test.ts`。既有 Desktop App Server 记录支持扩展发现与设置调用。浏览器面板与 MCP 共享设置由跨进程测试覆盖。本轮可访问浏览器面板，原生应用界面访问由宿主限制。 |
| Work 检查点 | 实现有缺陷 | `src/work-checkpoint.ts`、`test/work-checkpoint.test.ts`。原 SQLite 支持去重和旧记录；缺少版本及完整性验证。原始会话的可恢复性与本地检查点为独立证据。 |
| 本地调度和同线程恢复 | 部分实现 | `src/worker.ts`、`src/state.ts`、`src/repository.ts`、`test/scheduler.test.ts`。分段验收、独占锁、派发标记、丢失回执对账、手动暂停和时间窗口有夹具覆盖。旧基线缺少单独的自动恢复控制，派发前工作树变化存在竞争窗口。 |
| 自然重置与 Work 自动唤醒 | 平台验证受限 | 本地调度器有模拟刷新。历史真实同线程试验确认 App Server 重启后原线程和历史可读，第二回合超时。真实自然刷新后接续和 Work 自动唤醒缺少可复核记录。 |
| 安装、升级和卸载 | 部分实现 | `scripts/install.mjs`、`test/install.test.ts`。本机 PATH 内的全局 Codex 包缺少可选二进制。应用内 `0.173.0-alpha.4.1` 可用于只读探测和插件注册。调度器要求 `0.172.0-alpha.2`。旧版本安装状态在隔离目录验证，实际系统升级另行验收。 |
| 旧版并行存储及入口 | 兼容保留 | 旧 JSON 会话记录保持可读。独立 MCP 兼容模式、捆绑设置服务和本机浏览器共用后端设置。 |
| 科研日志 | 基线缺失 | 基线的 `research/live-compat/` 有定长只读记录，`research/scheduling/` 有合成过程事件。常规监管没有用户授权后可导出的本地结构化记录。 |
| 仿真、策略、证据链 | 自动化与模拟验证 | `research/scheduling/` 的配对运行覆盖五类任务图和五类额度环境。历史 1,200 个合成世界、10 个策略、12,000 条运行保存在桌面实验数据目录。稿件引用模拟、界面测试和真实读取与同线程先导。真实恢复与效率因果结论缺少观测。 |
| 本机安全与依赖 | 部分实现 | 默认回环 HTTP、MCP Bearer 验证、SQLite 文件检查、临时前缀安装。验收命令由任务作者授予本机执行权限。当前运行时依赖核查未返回已知公告。仓库未提供开源许可证或稳定版签发记录。 |

## 保留的技术债务

- 真实订阅用量的单位和每次模型回合的增量尚无法可靠映射。按窗口记录百分比，仿真使用独立资源单位。
- 账户上下文变化、外部工具执行和回合确认分属不同系统。无法核对结果时需要人工处理。外部副作用的幂等性取决于执行环境。
- 一个本地调度状态目录内锁住并发派发。跨机器和绕过调度器运行的进程需要各自授权与协调机制。
- 发布前仍需真实自然刷新、系统重启、原生 Desktop 和 Work 手动接续的完整测试，以及托管平台矩阵结果。
