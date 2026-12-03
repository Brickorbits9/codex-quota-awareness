# 额度感知插件

额度感知插件为 Codex 和 ChatGPT Work 的长任务读取实时用量。额度监管面向明确的长任务。额度未知时继续，可信读数达到暂停阈值或服务端确认限额时，保存进度、汇报并停下。续做时读取检查点，核对现有产物和额度，再接上原任务。

| 你想做什么 | 从哪里开始 |
| --- | --- |
| 为 Codex 长任务启用额度监管 | [安装到 Codex](#安装到-codex)，并启用 Hooks |
| 调整五小时、七天暂停阈值，或一键关闭 | 运行 `quota-awareness settings` |
| 让 ChatGPT Work 读取本机额度并保存进度 | [接入 ChatGPT Work](#接入-chatgpt-work) |
| 让本机 Git 项目在指定时段按步骤运行和恢复 | [使用本地调度器](#使用本地调度器) |

## 安装到 Codex

需要 **macOS 或 Linux、Git、Node.js 24+**，以及已用 ChatGPT 账号登录的 Codex。在终端执行以下命令。

```sh
git clone https://github.com/Brickorbits9/codex-quota-awareness.git
cd codex-quota-awareness
node scripts/install.mjs
```

脚本安装 `quota-awareness` 和 `quota-awareness-mcp`，并注册 MCP 和本地插件。重开 Codex，在设置的 **Hooks** 页面审核并信任额度感知的命令。普通交互 Hook 不读取额度。明确的长任务由技能和 MCP 低频检查。在已登记的本地调度任务中，Hooks 可辅助执行收尾规则。 [Codex Hooks](https://learn.chatgpt.com/docs/hooks)

- 默认安装在 `~/.local`。终端找不到命令时，可直接运行 `~/.local/bin/quota-awareness settings`，或把 `~/.local/bin` 加入 `PATH`。指定 `--prefix <绝对路径>` 时，使用对应的 `bin` 目录。
- 安装脚本会从 `PATH` 查找 Codex，在 macOS 上也能找到 ChatGPT 桌面应用附带的 CLI。可用 `QUOTA_CODEX_BIN` 指定路径。
- 只需 MCP 工具时，运行 `node scripts/install.mjs --mcp-only`。从旧版升级时，在仓库拉取新代码后运行 `node scripts/install.mjs --preserve-disabled`，沿用 Codex 插件和 MCP 的开关。客户端下一次连接会读取新版工具描述。

## 设置暂停阈值

```sh
quota-awareness settings
```

命令会用默认浏览器打开本机面板。支持 MCP Apps 面板的 ChatGPT 会话也可直接输入「打开额度感知设置」。在本机终端按 `Ctrl+C` 可以关闭浏览器面板的本地服务。 [ChatGPT 插件面板](https://developers.openai.com/plugins/build/chatgpt-ui)

首次使用默认启用，**五小时和七天阈值均为 8%**。两个滑块可以分别在 **0%–100%** 之间按 **1%** 调节，支持拖动和方向键。松手或完成键盘调节后自动保存。

例如将**五小时设为 3%，七天设为 2%**。当五小时窗口降到 3% 或以下，或者七天窗口降到 2% 或以下，任务就进入收尾。点一下「启用额度感知」即可关闭自动额度干预，重新打开时沿用之前的阈值。

设置保存在运行插件的电脑上。MCP、Hooks 和调度器使用同一个状态目录时共享设置。默认目录为 `~/.local/share/codex-quota-awareness`。使用自定义目录时，让 MCP 和 Hooks 的运行环境设置同一个 `QUOTA_STATE_DIR`，面板与调度命令也可用 `--state-dir <路径>` 指向该目录。

## 任务暂停后怎么继续

插件从已登录的 Codex 读取实时窗口。普通会话、短任务和单个短交付物跳过额度检查。明确的长任务开始时检查一次，仍有大量工作时才在 `recheckAt` 之后复查。正常读数缓存 45 秒，读取失败冷却 180 秒，并发预算请求共享一次实时读取。余额偏紧时可缩小步骤并继续。暂停判断使用新读数。额度读数一般只供内部判断，询问额度时才报告具体数字。 [额度数据来源](https://learn.chatgpt.com/docs/app-server)

暂停汇报包含**已完成事项、验证结果、下一步和检查点 ID**。回到同一任务说「继续完成」，必要时附上 ID。模型会读回接续记录，核对工作区文件和最新额度。会话检查点包含进度、产物引用和下一步，实际产物保存在任务工作区。重复保存相同进度会返回同一个检查点 ID。已交给本地调度器的任务另有 Git 检查点与报告。

| MCP 工具 | 用途 |
| --- | --- |
| `check_work_budget` | 按 `low`、`medium` 或 `high` 估算下一步成本，返回继续、缩小步骤或可信额度暂停。已知重置时间时附 `resumeAfter` |
| `save_work_checkpoint` | 保存任务目标、进度、验证情况、产物引用和接续动作 |
| `load_work_checkpoint` | 用原任务交接中的 ID 读取检查点 |
| `open_quota_settings` | 打开面板或读取当前开关与阈值 |
| `read_codex_quota` | 在明确请求额度诊断时查看原始窗口 |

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

> 只对明确耗时的长任务或用户主动要求监管时调用 `check_work_budget`，开始时一次，之后遵守 `recheckAt`。普通任务跳过额度工具。收到 `continue`、`short`、`unavailable` 或工具出错时继续。收到可信 `checkpoint` 或用户要求暂停时保存实际进度一次。恢复原任务时读取检查点，核对产物，并在监管开启时检查一次。用户关闭或要求绕过时跳过监管。

Work 检查点支持原会话手动接续。若客户端提供经用户授权的同会话定时能力，可用可信重置时间安排接续。MCP 只返回重置时间和检查点 ID。已登记的本机任务由下文的调度器在同一 Codex 线程续跑。

## 使用本地调度器

适用于有 Git 仓库、可拆成若干步骤的 Codex 任务。调度器在独立 Git worktree 中运行，在指定时区和工作时段内按依赖派发。每一步都跟踪文件、验收结果和检查点。额度恢复后，调度器核对原账户、线程和工作树，再续做未验收的步骤。新任务读取不到额度时，在验证账户和工作树后可执行计划内的单个步骤。额度偏紧时优先选成本较低的可验收步骤。服务连接故障进入独立的重试状态。确认达到暂停阈值时安排在有关窗口重置后复查。服务端确认限额且重置时间未知时，使用逐步延长的间隔重查。

1. 调度和 `probe` 使用 `codex-cli 0.172.0-alpha.2` 协议。当前 CLI 版本不同时，可在仓库中单独安装对应版本。`probe` 会在额度允许时运行一次短回合，检查原线程能否在 App Server 重启后恢复。

   ```sh
   npm install --prefix "$PWD/.local-codex" --no-audit --no-fund @openai/codex@0.172.0-alpha.2
   export QUOTA_CODEX_BIN="$PWD/.local-codex/node_modules/.bin/codex"
   "$QUOTA_CODEX_BIN" login status
   quota-awareness probe
   ```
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

本地报告保存于状态目录的 `reports/`，工作树位置和 Git 检查点引用写在报告里。遇到账户、线程或工作树变化时，调度器会保留进度并要求核对。若工作树在回合结束后有你认可的手动改动，可以用 `quota-awareness resume <任务ID> --accept-changes` 继续。自定义状态目录应放在被调度的 Git 项目之外，并让相关命令和后台服务指向同一位置。

## 常见问题

| 现象 | 检查方式 |
| --- | --- |
| 找不到命令或设置面板 | 确认运行的是升级后的 `quota-awareness`，并检查安装目录的 `bin` 是否在 `PATH` |
| ChatGPT 里没有出现设置面板 | 刷新已连接的插件，核对 MCP Apps 支持。也可以在运行插件的电脑上执行 `quota-awareness settings` |
| 额度显示未确认 | 用 `quota-awareness limits` 检查登录、工作区和实时额度窗口，用 `quota-awareness watch --seconds 30` 观察窗口变化。Work 还需确认中继在线 |
| 实时余量高于暂停阈值，任务仍在等候 | 核对近期服务端限额、计划允许的执行时段、连接状态和任务报告 |
| 暂停后查不到进度 | 使用原任务的检查点 ID，确认连接指向保存该记录的设备和状态目录。会话检查点在 `work-checkpoints/`，调度任务从 `status` 或 `reports/` 查看 |
| 某个窗口达到阈值仍未暂停 | 确认开关已启用、改动显示已保存，且 MCP、Hooks 或调度器读取的是同一个状态目录 |

## 其他本机 MCP 客户端

stdio 客户端可运行 `quota-awareness-mcp stdio`。Streamable HTTP 模式使用 `quota-awareness-mcp http`，从环境读取 `QUOTA_MCP_HTTP_TOKEN`，令牌使用 32–256 个 URL 安全字符。客户端向 `http://127.0.0.1:8765/mcp` 发送 Bearer 认证。可用 `QUOTA_MCP_HTTP_PORT` 更改端口，服务绑定本机回环地址。

## 从源码验证

```sh
npm ci
npm run protocol
npm run typecheck
npm test
npm run build
```

测试使用本地额度夹具，覆盖普通对话零探测、读数失败继续、短档建议、缓存与冷却、两个阈值的独立触发、开关持久化、检查点去重，以及 Git worktree 的派发与同线程恢复。
