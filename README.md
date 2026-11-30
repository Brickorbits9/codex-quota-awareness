# 额度感知插件

在 Codex 和 ChatGPT Work 中调用 `read_codex_quota`，读取运行插件的设备上当前 Codex 登录账户的额度。该工具每次从 Codex App Server 的 `account/rateLimits/read` 采集快照，返回采集时间、计量桶、剩余百分比和重置时间。不同套餐可返回不同的用量窗口，缺失字段显示为未知。对使用共享额度的账户，Work 和 Codex 共用同一份套餐额度。应用中显示的数据以运行插件的设备所登录的账户及工作区为准。 [Codex App Server](https://learn.chatgpt.com/docs/app-server) · [Work 与 Codex 用量说明](https://help.openai.com/en/articles/20001516-managing-usage-with-gpt-6-astra-in-work-and-codex)

## 安装到 Codex

准备 Git、Node.js 24+ 和已用 ChatGPT 账户登录的 Codex。安装脚本支持 macOS 和 Linux，优先使用 PATH 中可运行的 Codex CLI，在 macOS 上也能发现 ChatGPT 桌面应用自带的 CLI。可通过 `QUOTA_CODEX_BIN` 明确指定 Codex 路径。

在仓库根目录执行安装命令。

```sh
node scripts/install.mjs
```

脚本编译并安装 `quota-awareness`、`quota-awareness-mcp`，然后使用 Codex CLI 注册本地 MCP 服务。默认安装路径为 `~/.local`，可通过 `--prefix <绝对路径>` 指定。将安装目录加入 PATH，即可在终端直接使用这两个命令。

```sh
export PATH="$HOME/.local/bin:$PATH"
quota-awareness limits
```

重新打开 Codex，在新会话发送这条查询请求。

> 调用 read_codex_quota，列出当前可用的额度窗口、剩余百分比和重置时间，并注明采集时间。

MCP 工具只查询额度。独立的终端命令 `quota-awareness limits` 可用来对照输出，`quota-awareness watch --seconds 60` 可观察额度变化通知。

## 接入 ChatGPT Work

在支持 Work 和自定义 MCP 插件的 ChatGPT 工作区，使用 OpenAI Secure MCP Tunnel 接入本机的 stdio MCP 服务。Work 使用与本机 Codex 相同的 ChatGPT 账户和工作区。运行中继的设备需要能够访问本机 Codex 登录环境，并保持开机和联网。

1. 在 OpenAI Platform 创建专用 MCP Tunnel，关联目标 ChatGPT 工作区，并在本机安装官方 `tunnel-client`。创建隧道需要 Tunnels Read + Manage，运行中继和选择隧道需要 Tunnels Read + Use。将运行用 API 密钥通过本机安全输入提供给 `CONTROL_PLANE_API_KEY`，并把隧道标识设为 `CONTROL_PLANE_TUNNEL_ID`。查询个人额度时使用个人工作区。 [Secure MCP Tunnel 设置](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
2. 在安装插件的设备上初始化并运行中继。

   ```sh
   tunnel-client init \
     --sample sample_mcp_stdio_local \
     --profile quota-awareness \
     --tunnel-id "$CONTROL_PLANE_TUNNEL_ID" \
     --mcp-command "'$HOME/.local/bin/quota-awareness-mcp' stdio"
   tunnel-client doctor --profile quota-awareness --explain
   tunnel-client run --profile quota-awareness
   ```

   使用过 `--prefix` 时，将示例中的路径替换为实际的 `quota-awareness-mcp` 绝对路径。如果本机通过 `QUOTA_CODEX_BIN` 指定登录所使用的 Codex，在同一环境启动 `tunnel-client`。
3. 在 ChatGPT 网页打开 Plugins，点击加号，选择 **Add custom MCP server**。在 **Connection** 选择 **Tunnel** 并选中同一条隧道。按表单完成认证设置，创建私有插件并确认可发现 `read_codex_quota`。 [连接并测试插件](https://developers.openai.com/plugins/deploy/connect-chatgpt)
4. 打开 ChatGPT Work 会话，启用额度感知插件并发送与 Codex 相同的查询请求。确认工具调用成功，核对模型列出的窗口和采集时间。中继停机时查询不可用。

## 其他本地 MCP 客户端

stdio 客户端可直接启动 `quota-awareness-mcp stdio`，命令默认也使用 stdio。用 Streamable HTTP 调试时，在本机环境设置 `QUOTA_MCP_HTTP_TOKEN`，使用 32 至 256 个 URL 安全字符。启动 `quota-awareness-mcp http` 后，客户端向 `http://127.0.0.1:8765/mcp` 发送 Bearer 认证。可用 `QUOTA_MCP_HTTP_PORT` 修改端口。HTTP 服务绑定本机回环地址。

## Codex 本地任务调度

调度器在每个步骤前检查额度。任务在独立 Git worktree 中执行，SQLite 保存执行意图、报告和恢复时间。额度不足时保存 Git 检查点，额度恢复后可在任务允许的时段从原线程继续。

本地调度和线程恢复探查使用固定协议版本 `codex-cli 0.172.0-alpha.2`。如果当前 Codex 使用其他版本，可在仓库内放一份独立 CLI。

```sh
npm install --prefix "$PWD/.local-codex" --no-audit --no-fund @openai/codex@0.172.0-alpha.2
export QUOTA_CODEX_BIN="$PWD/.local-codex/node_modules/.bin/codex"
"$QUOTA_CODEX_BIN" login status
quota-awareness probe
```

`probe` 会在额度足够时消耗一次短回合，重启 App Server 并核对原线程历史。可用 `quota-awareness install-agent` 在 macOS 安装后台调度，追加 `--notify` 可接收等待、恢复和完成通知。服务会记住安装时的 Codex 路径，在登录后启动，每 5 秒扫描本地待办，到检查时间读取额度。卸载服务使用 `quota-awareness uninstall-agent`，现有任务数据和工作树可继续查看。

### 两步实机验收

在仓库根目录执行以下命令。样例使用单独的临时 Git 仓库和状态目录，正常完成需要两个模型回合。样例的执行时段是北京时间 09:00–23:00。

```sh
quota_sample_dir=$(mktemp -d "${TMPDIR:-/tmp}/quota-example.XXXXXX")
git init -q "$quota_sample_dir/repo"
git -C "$quota_sample_dir/repo" -c core.hooksPath=/dev/null -c commit.gpgsign=false \
  -c user.name=Sample -c user.email=sample@example.test commit --allow-empty -qm sample
quota-awareness run examples/two-step.json --cwd "$quota_sample_dir/repo" --state-dir "$quota_sample_dir/state"
quota-awareness tick --state-dir "$quota_sample_dir/state"
quota_sample_task=$(quota-awareness status --state-dir "$quota_sample_dir/state" | awk 'NR == 1 { print $1 }')
quota-awareness status "$quota_sample_task" --state-dir "$quota_sample_dir/state"
```

验收报告应显示 `已验收 2/2`，报告所列工作树应包含 `quota-example/message.txt` 和 `quota-example/show.mjs`。如果进入额度等待，保留样例目录，到报告所列的检查时间后再次运行同一条 `tick`。自然重置验收需在已启用后台调度的任务上观察恢复，无需手动执行 `tick`。

### 安装调度技能与 Hooks

如需在 Codex 中使用本地任务调度技能和 Hooks，在仓库根目录添加本地 marketplace。CLI 需要出现在 Codex 进程的 PATH 中。安装后重新打开 Codex，按界面提示审核 Hooks。

```sh
"${QUOTA_CODEX_BIN:-codex}" plugin marketplace add "$PWD"
"${QUOTA_CODEX_BIN:-codex}" plugin add quota-awareness@quota-awareness-local
```

插件提供任务拆分、提交和进度交接。Hooks 只在已登记线程的工作树内生效，可给模型补充额度上下文，并在收尾时拦截部分新的依赖安装或构建。核心派工和回合中断由调度器控制。

## 提交和查看任务

先按 [两步任务示例](examples/two-step.json) 建立计划。每步声明目标、成本档、依赖、可暂停边界、文件产物和验收命令。验收命令是参数数组，调度器用本机用户执行。只提交自己信任且允许执行的验收命令。请用一个已经提交过的独立 Git 项目试跑示例。

```sh
quota-awareness run ./examples/two-step.json --cwd /你的/Git项目
quota-awareness status
quota-awareness status <任务ID>
quota-awareness pause <任务ID>
quota-awareness resume <任务ID>
quota-awareness cancel <任务ID>
```

`run` 登记任务并检查一次待办，后台服务继续驱动后续步骤。只登记可加 `--enqueue`。也可在终端用 `quota-awareness serve` 常驻或用 `quota-awareness tick` 手动执行一次。报告由本地状态直接生成，额度耗尽后仍可查看。默认数据位置是 `~/.local/share/codex-quota-awareness`，在其 `reports` 子目录可查看每项任务的 Markdown 报告。可用 `--state-dir` 或 `QUOTA_STATE_DIR` 指定状态目录。自定义目录应位于被管理的 Git 项目之外，安装后台服务时应使用同一个目录。

每一步事务化登记文件路径、内容摘要、验收结果和检查点。需要查看已保留的某个文件时，可在项目里运行 `git show <检查点引用>:<文件路径>`。成果留在报告所列工作树中，可审核后自行提交。遇到未登记的改动时，调度器暂停并保留原文件。核对后用 `resume <任务ID> --accept-changes` 接受工作树的当前状态。回合是否已启动不明时，`resume` 会重查原线程。对不上历史的回合继续等待人工核对。

## 额度和恢复规则

- 每次发起新回合前确认同一登录账户、有效的额度快照、指定的工作时段和仍待完成的步骤。默认要求 5 小时和 7 天两个窗口，按接口实际返回的时长识别。模型有单独计量桶时可在计划里指定 `limitId`，调度器也识别服务端标注为当前模型的桶。
- 余量大于 20% 时，按依赖和优先级选择预算允许的步骤。余量高于 8% 且不超过 20% 时，只选择有足够收尾空间的低成本步骤。成本档是开发期估计值，单位为额度百分点，分别为 3、10、20，另预留 8 个百分点。任务要提前切成可独立验收的小步骤。
- 余量触及 8%、窗口信息缺失或后端拒绝用量时，停止派发。活跃回合收到收尾指令，默认 20 秒后仍在运行则请求中断。额度读取期间收到的低额度通知会收紧本轮预算。派发前收到登录账户变动则暂停核对。恢复由完整读取确认。
- 同一状态目录同时只能有一个执行器派工，同一 Git 仓库只能有一个活动任务。恢复会核对原线程和未确认回合，已有验收结果会保留。原线程或账户无法确认时等待核对。首版不自动开启替代线程。
- 调度器管理本机 Git 工作树中的 Codex 任务。Work 可通过 MCP 查询额度，并可在拥有项目访问权限时读取本地报告交接。

[Codex App Server](https://learn.chatgpt.com/docs/app-server) · [插件打包](https://developers.openai.com/plugins/build/plugins) · [Hooks](https://learn.chatgpt.com/docs/hooks)

## 开发验证

```sh
npm ci
npm run protocol
npm run typecheck
npm test
npm run build
```

测试会通过 MCP 客户端检查工具发现、额度刷新和故障返回，再通过模拟 App Server、真实 Git worktree 和 SQLite 验证任务调度。测试中的额度数据来自本地夹具。
