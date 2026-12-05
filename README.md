# 额度感知插件

[English](README.en.md) · [更新日志](CHANGELOG.md)

**当前源码 v0.8.0-rc.2 发布候选**。GitHub Releases 提供 **v0.7.0 预览版**。 [下载预览版](https://github.com/Brickorbits9/codex-quota-awareness/releases/tag/v0.7.0)

额度感知插件为 Codex 和 ChatGPT Work 中明确的长任务读取实时用量。可信额度达到暂停阈值或服务端明确限额时保存进度。续做时读取检查点，核对现有产物和额度，再接上原任务。

| 你想做什么 | 从哪里开始 |
| --- | --- |
| 为 Codex 长任务启用额度监管 | [安装到 Codex](#安装到-codex)，并启用 Hooks |
| 调整五小时、七天暂停阈值，或一键关闭 | [打开设置](#设置暂停阈值) |
| 让 ChatGPT Work 读取本机额度并保存进度 | [接入 ChatGPT Work](#接入-chatgpt-work) |
| 让本机 Git 项目在指定时段按步骤运行和恢复 | [使用本地调度器](#使用本地调度器) |

## 安装到 Codex

需要 **macOS 或 Linux、Git 和 Node.js 24+**。要从源码安装候选版，先在仓库内安装 **Codex CLI 0.172.0-alpha.2** 并指定路径。安装脚本用它生成协议类型、构建并注册插件。运行额度功能需要用 ChatGPT 账号登录 Codex。

```sh
git clone https://github.com/Brickorbits9/codex-quota-awareness.git
cd codex-quota-awareness
npm install --prefix "$PWD/.local-codex" --no-save --no-audit --no-fund @openai/codex@0.172.0-alpha.2
export QUOTA_CODEX_BIN="$PWD/.local-codex/node_modules/.bin/codex"
"$QUOTA_CODEX_BIN" --version
"$QUOTA_CODEX_BIN" login status
node scripts/install.mjs
~/.local/bin/quota-awareness settings
```

若还未登录，运行 `"$QUOTA_CODEX_BIN" login`。复现已验证的候选版源码时，可在安装前检出 `f80978a`。 [验证提交](https://github.com/Brickorbits9/codex-quota-awareness/tree/f80978a3f5672e1aea27c8c559e0ce8e4974c373)

脚本安装 `quota-awareness` 和 `quota-awareness-mcp`，注册本地插件及工作流 MCP，并绑定随附的 Desktop 设置服务。重开桌面应用，在 **插件 → 额度感知** 查看插件详情。使用 Hooks 前，在 **Hooks** 设置中审核并信任额度感知的命令。普通交互 Hook 不读取额度。明确的长任务由技能和 MCP 低频检查。 [本地插件安装](https://developers.openai.com/plugins/build/plugins#install-a-local-plugin-manually) · [Codex Hooks](https://learn.chatgpt.com/docs/hooks)

- 默认安装在 `~/.local`。终端找不到命令时，可直接运行 `~/.local/bin/quota-awareness settings`，或把 `~/.local/bin` 加入 `PATH`。指定 `--prefix <绝对路径>` 时，使用对应的 `bin` 目录。
- 已有候选版安装包时，在对应源码目录运行 `node scripts/install.mjs --tarball <安装包路径> --sha256 <可信摘要>`。只安装独立 MCP 时附加 `--mcp-only`。
- 从已注册的旧版升级时，附加 `--preserve-disabled`，沿用插件和独立 MCP 的开关。安装器保留设置及检查点，重开客户端即可重新加载。
- 卸载时，先退出设置面板及调度器。如果启用了后台调度，执行 `quota-awareness uninstall-agent`。使用安装时的 Codex CLI 依次执行 `plugin remove quota-awareness@quota-awareness-local`、`plugin marketplace remove quota-awareness-local`、`mcp remove quota-awareness`，再用 `npm uninstall --global --prefix ~/.local codex-quota-awareness` 移除命令。自定义安装使用原先的前缀，状态目录保留。

## 设置暂停阈值

在本机运行 `quota-awareness settings`，在默认浏览器打开面板。面板支持自动保存、恢复默认、诊断和深色模式。终端按 `Ctrl+C` 停止本机面板。

支持 MCP Apps 的客户端中可发起「打开额度感知设置」。真实 Desktop App Server 已识别候选版全局和会话入口元数据，并验证设置读写。侧栏、原生设置页面和首次引导仍待实机验收。 [桌面扩展协议](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md) · [MCP Apps 面板](https://developers.openai.com/plugins/build/chatgpt-ui)

「自动恢复本地任务」控制额度等待中的已登记任务。关闭后可以用 `quota-awareness resume <任务 ID>` 请求一次经核验的恢复。已登记任务沿用原有自动恢复授权。Work 会话依据同一会话保存的交接记录手动接续。

首次使用默认启用，**五小时和七天阈值均为 8%**。两个滑块可以分别在 **0%–100%** 之间按 **1%** 调节，支持拖动和方向键。松手或完成键盘调节后自动保存。

例如将**五小时设为 3%，七天设为 2%**。当五小时窗口降到 3% 或以下，或者七天窗口降到 2% 或以下，任务就进入收尾。点一下「启用额度监管」即可关闭自动额度干预，重新打开时沿用之前的阈值。客户端的插件连接开关单独管理。关闭额度监管后，保持插件连接即可继续访问设置。

设置默认保存在本机 `~/.local/share/codex-quota-awareness`。自定义时，使用被调度 Git 仓库之外的私有目录，让 MCP、Hooks、调度器和面板指向同一个 `QUOTA_STATE_DIR`。调度和面板命令也支持 `--state-dir <路径>`。任务记录可包含计划、路径、验收输出和检查点，分享前请先检查。 [隐私说明](PRIVACY.md)

## 任务暂停后怎么继续

插件从已登录的 Codex 读额度。普通会话、短任务和关闭监管的任务跳过自动探测。明确的长任务开始时检查一次，仍有大量工作时才在 `recheckAt` 之后复查。同范围的并发检查共享请求。可核对文件凭证范围的健康读数最多缓存 45 秒，读取失败冷却 180 秒。暂停判断使用新读数。 [额度数据来源](https://learn.chatgpt.com/docs/app-server)

| `check_work_budget` 状态 | 处理 |
| --- | --- |
| `continue` | 继续当前任务 |
| `short` | 可缩小下一步，继续执行 |
| `checkpoint` | 可信额度触及任一窗口的阈值，保存进度并暂停 |
| `rate_limited` | 服务端明确限额，保存进度并暂停 |
| `unavailable` | 读数无法确认，继续原任务 |
| `disabled` | 监管关闭或当前任务绕过，继续原任务 |

可确认重置时间时，响应附带 `resumeAfter`。关闭监管时仍可手动查看额度。

暂停汇报包含**已完成事项、验证结果、下一步和检查点 ID**。回到同一任务说「继续完成」，必要时附上 ID。模型会读回接续记录，核对工作区文件和最新额度。会话检查点包含进度、产物引用和下一步，实际产物保存在任务工作区。重复保存相同进度会返回同一个检查点 ID。已交给本地调度器的任务另有 Git 检查点与报告。

会话检查点可附上任务、会话和 Git 标识，以及 `artifactIntegrity` 产物清单。清单的每项包含工作目录内的相对 `path` 和已计算的 `sha256`。在保存检查点的设备上执行 `quota-awareness checkpoint verify <检查点ID> --cwd <工作目录>`，即可核对文件是否与清单一致。缺少清单、文件变化、缺失或无法读取时，命令会返回对应状态和非零退出码。检查点回执确认进度已记录。原会话恢复和实际产物可用性分别由客户端及工作目录决定。

| MCP 工具 | 用途 |
| --- | --- |
| `check_work_budget` | 按下一步成本档判断处理方式 |
| `save_work_checkpoint` | 保存任务目标、进度、验证情况、产物引用和接续动作 |
| `load_work_checkpoint` | 用原任务交接中的 ID 读取检查点 |
| `open_quota_settings` | 打开面板或读取当前开关与阈值 |
| `read_codex_quota` | 在明确请求额度诊断时查看原始窗口。关闭监管时仍可手动查询 |

## 接入 ChatGPT Work

需要支持自定义 MCP 插件的 ChatGPT 工作区。在适用共享额度的情况下，Work 可参考同一 ChatGPT 账号、同一工作区的本机 Codex 用量。使用私有连接，并让运行中继的电脑保持开机、联网及 Codex 登录。 [Work 中的 MCP](https://learn.chatgpt.com/docs/extend/mcp)

1. 在 OpenAI Platform 为目标工作区创建 **Secure MCP Tunnel**，安装官方 `tunnel-client`。创建隧道需要 **Tunnels Read + Manage**，运行中继需要 **Tunnels Read + Use**。按官方流程在本机配置 `CONTROL_PLANE_API_KEY` 与 `CONTROL_PLANE_TUNNEL_ID`。 [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
2. 在已安装插件的电脑上初始化、检查并启动中继。自定义安装位置时，替换示例里的可执行文件路径。使用了 `QUOTA_CODEX_BIN` 或 `QUOTA_STATE_DIR` 时，在中继的运行环境中使用相同设置。

   ```sh
   tunnel-client init \
     --sample sample_mcp_stdio_local \
     --profile quota-awareness \
     --tunnel-id "$CONTROL_PLANE_TUNNEL_ID" \
     --mcp-command "'$HOME/.local/bin/quota-awareness-mcp' stdio"
   tunnel-client doctor --profile quota-awareness --explain
   tunnel-client run --profile quota-awareness
   ```
3. 在 ChatGPT 的 **Plugins** 中添加自定义 MCP 服务。连接方式选 **Tunnel**，选择刚创建的隧道，再为 Work 会话启用插件。 [连接并测试插件](https://developers.openai.com/plugins/deploy/connect-chatgpt)
4. 把下方规则加入 Work 项目指令，或将仓库里的额度感知技能和 MCP 连接打包为私有插件。 [额度感知技能](plugins/quota-awareness/skills/quota-awareness/SKILL.md) · [私有插件打包](https://developers.openai.com/plugins/build/plugins)

> 明确耗时的长任务开始时检查一次，只在 `recheckAt` 到时且仍有大量工作时复查。普通任务跳过检查。`continue`、`short`、`unavailable`、`disabled` 或读取异常时继续。可信 `checkpoint`、`rate_limited` 或用户要求暂停时，保存实际进度一次。恢复原任务时读取检查点，核对产物，并在监管开启时检查一次。

Work 检查点用于原会话手动接续。Work 原会话恢复仍待端到端验收。本地调度器为已登记 Git 项目提供同一 Codex 线程续跑。

## 使用本地调度器

适用于有 Git 仓库、可拆成若干步骤的 Codex 任务。调度器在独立 Git worktree 中运行，在指定时区和工作时段内按依赖派发。每一步都跟踪文件、验收结果和检查点。额度恢复后，调度器核对原账户、线程和工作树，再续做未验收的步骤。新任务读取不到额度时，在验证账户和工作树后可执行计划内的单个步骤。额度偏紧时优先选成本较低的可验收步骤。服务连接故障进入独立的重试状态。确认达到暂停阈值时安排在有关窗口重置后复查。服务端确认限额且重置时间未知时，使用逐步延长的间隔重查。

1. 调度和 `probe` 使用安装步骤固定的 `codex-cli 0.172.0-alpha.2`。在启动调度器的终端保留 `QUOTA_CODEX_BIN` 设置。`quota-awareness probe` 可在额度允许时运行一次短回合，检查 App Server 重启后的同线程恢复。
2. 参照仓库中的两步计划，填写执行时段、每步目标、成本、依赖、可暂停边界、产物和验收命令。验收命令以本机用户身份执行，使用你信任的命令。目标 Git 仓库须已有提交。 [两步任务计划](examples/two-step.json)
3. 登记任务并查看报告。下方命令从本插件仓库运行，请将路径改为你的目标 Git 项目。

   ```sh
   quota-awareness run examples/two-step.json --cwd "/你的/Git项目"
   quota-awareness status
   ```

| 命令 | 用途 |
| --- | --- |
| `run ... --enqueue` | 只登记任务，交给后台执行 |
| `status <任务ID>` | 查看当前步骤、验收结果、工作树和下次检查时间 |
| `pause <任务ID>` / `resume <任务ID>` | 手动暂停或恢复 |
| `cancel <任务ID>` | 取消后续执行并保留已有工作树 |
| `tick` / `serve` | 检查一次待办，或在终端持续调度 |
| `install-agent --notify` / `uninstall-agent` | 在 macOS 安装带通知的后台调度，或卸载该服务 |

本地报告保存于状态目录的 `reports/`，工作树位置和 Git 检查点引用写在报告里。遇到账户、线程或工作树变化时，调度器会保留进度并要求核对。若工作树在回合结束后有你认可的手动改动，可以用 `quota-awareness resume <任务ID> --accept-changes` 继续。自定义状态目录应放在被调度的 Git 项目之外，并让相关命令和后台服务指向同一位置。关闭监管后，调度器仍核对已登记任务的账户；只有用旧版额度账户 ID 登记且缺少当前用户 ID 的任务需要重新启用监管以完成核验。

## 常见问题

| 现象 | 检查方式 |
| --- | --- |
| 找不到命令或设置面板 | 确认运行的是升级后的 `quota-awareness`，并检查安装目录的 `bin` 是否在 `PATH` |
| ChatGPT 里没有出现设置面板 | 刷新已连接的插件，核对 MCP Apps 支持。也可以在运行插件的电脑上执行 `quota-awareness settings` |
| 额度显示未确认 | 用 `quota-awareness limits` 检查登录和实时额度窗口，用 `quota-awareness watch --seconds 30` 观察窗口变化。Work 还需确认中继在线 |
| 实时余量高于暂停阈值，任务仍在等候 | 核对近期服务端限额、计划允许的执行时段、连接状态和任务报告 |
| 暂停后查不到进度 | 用原检查点 ID，确认连接指向保存记录的设备和状态目录。会话检查点存于 `work-checkpoints/checkpoints.sqlite`，旧 JSON 记录仍可读取。调度任务从 `status` 或 `reports/` 查看 |
| 某个窗口达到阈值仍未暂停 | 确认开关已启用、改动显示已保存，且 MCP、Hooks 或调度器读取的是同一个状态目录 |

## 其他本机 MCP 客户端

stdio 客户端可运行 `quota-awareness-mcp stdio`。Streamable HTTP 模式使用 `quota-awareness-mcp http`，从环境读取 `QUOTA_MCP_HTTP_TOKEN`，令牌使用 32–256 个 URL 安全字符。客户端向 `http://127.0.0.1:8765/mcp` 发送 Bearer 认证。可用 `QUOTA_MCP_HTTP_PORT` 更改端口，服务绑定本机回环地址。

## 验证与兼容性

- **托管回归**覆盖 macOS 和 Ubuntu，各使用 Node.js 24、26。候选版四个组合均通过构建、依赖审计、测试和安装包检查。 [CI 记录](https://github.com/Brickorbits9/codex-quota-awareness/actions/runs/47383627645)
- **真实 macOS 验证**覆盖隔离安装与卸载、双窗口只读查询、浏览器设置交互，以及 Desktop App Server `0.173.0-alpha.4.1` 对插件元数据和设置读写的支持。
- **真实本地两步任务**在固定 Codex CLI 上通过两个独立调度周期执行并验收，同一线程接续且源仓库保持干净。自然额度刷新后的自动恢复、系统重启恢复、Desktop 界面和 Work 接续仍待端到端验证。 [验收标准](docs/RELEASE_CRITERIA.md)

源码验证命令为 `npm ci`、`npm run protocol`、`npm run typecheck`、`npm test` 和 `npm run build`。生成协议前需按安装步骤设置 `QUOTA_CODEX_BIN`。

## 研究复现

产品调度使用固定阈值。研究代码在独立仿真环境比较自适应策略和基线，敏感性实验比较安全预留、复查间隔和检查点成本等参数。仿真用量采用独立单位。

```sh
node --test research/scheduling/policy.test.mjs
node research/scheduling/sensitivity.mjs pilot /tmp/quota-sensitivity
python3 research/scheduling/sensitivityFigure.py /tmp/quota-sensitivity/summary.json /tmp/quota-figures
```

图表脚本需要 Python 3 和 Matplotlib。科研事件采集默认关闭，用户可以在本机启动、停止、导出和删除。事件仅记录调用路径、耗时和状态等结构化字段。 [实验复现与采集](research/README.md) · [隐私说明](PRIVACY.md)
