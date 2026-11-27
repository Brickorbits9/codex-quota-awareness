# Codex 额度感知插件

把 Codex 开发任务拆成可独立验收的步骤。调度器在每一步前读取 ChatGPT 额度，低额度时保留当前成果，额度恢复后在允许的工作时间内从同一线程继续。任务在独立 Git worktree 中运行，SQLite 保存执行意图、报告和恢复时间。已验收和部分完成的文件通过 Git 检查点保留。

[原架构与开发计划](docs/额度感知插件_架构与开发计划.md) · [验证记录](docs/验收记录.md)

## Mac 安装

需要 Git、Node.js 24+ 和已登录 ChatGPT 的 Codex CLI。首版协议固定为 `codex-cli 0.172.0-alpha.2`。如果系统上的 Codex 是其他版本，可在源码目录安装一个独立副本。

```sh
npm install --prefix "$PWD/.local-codex" --no-audit --no-fund @openai/codex@0.172.0-alpha.2
export QUOTA_CODEX_BIN="$PWD/.local-codex/node_modules/.bin/codex"
"$QUOTA_CODEX_BIN" login status
```

已有对应版本时可跳过独立副本步骤。退出终端后，如仍需使用该副本，在新的终端里重新设置 `QUOTA_CODEX_BIN`。下载包附带可直接安装的 `codex-quota-awareness-0.2.2.tgz`。从 Git 源码安装时，先生成协议并编译。

```sh
npm ci
npm run protocol
npm run build
npm install -g .
```

使用下载包可在解压后的外层目录运行 `npm install -g ./codex-quota-awareness-0.2.2.tgz`。安装后先验证额度和线程，再启用后台调度。

```sh
quota-awareness limits
quota-awareness probe
quota-awareness install-agent
```

`probe` 会在额度足够时消耗一次短回合，重启 App Server 并核对原线程历史。 `watch --seconds 60` 可观察额度滚动通知，并在结束时补查。 `install-agent` 在当前 macOS 用户下安装后台调度器。加 `--notify` 可在进入额度等待、恢复或完成时接收本机通知。服务会记住安装时的 Codex 路径，在登录后启动，每 5 秒扫描本地待办，到检查时间才读额度。机器休眠期间任务等待唤醒。卸载后台服务用 `quota-awareness uninstall-agent`，任务数据与 worktree 会保留。

### 两步实机验收

在解压出的 `codex-quota-awareness` 源码目录执行以下命令。样例使用单独的临时 Git 仓库和状态目录，正常完成需要两个模型回合。样例的执行时段是北京时间 09:00–23:00。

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

### 在 Codex 安装插件

在项目源码目录添加本地 marketplace。使用对应版本的 Codex 命令，安装后重新打开 Codex，按其界面审核插件 Hooks。CLI 需要出现在 Codex 进程的 PATH 中。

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
- 首版面向本机 Git 工作树的文件开发。原生 Work 和 Computer Use 可用本地报告做进度交接，自动控制与续跑需要各入口的真实验证。

[Codex App Server](https://learn.chatgpt.com/docs/app-server) · [插件打包](https://developers.openai.com/plugins/build/plugins) · [Hooks](https://learn.chatgpt.com/docs/hooks)

## 开发验证

```sh
npm ci
npm run protocol
npm run typecheck
npm test
npm run build
```

测试会启动独立的模拟 App Server，并使用真实 Git worktree、SQLite 和验收进程。不会调用模型。
