import { realpath } from "node:fs/promises";
import { parseArgs } from "node:util";
import { checkVersion } from "./codex-version.ts";
import { inspectQuota, probeRestart } from "./probe.ts";

const usage = `用法
  npm run quota -- limits [--cwd <目录>]
  npm run quota -- watch [--seconds <1-300>] [--cwd <目录>]
  npm run quota -- probe [--model <模型>] [--cwd <目录>]

limits  读取额度快照
watch   等待额度通知，默认 30 秒，结束后重新读取额度
probe   发起一次短回合，重启 App Server 并验证原线程及回合历史`;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      cwd: { type: "string" },
      model: { type: "string" },
      seconds: { type: "string" },
    },
  });
  const [command] = positionals;
  if ((values.help || !command) && positionals.length <= 1) {
    console.log(usage);
  } else {
    if (positionals.length !== 1 || !["limits", "watch", "probe"].includes(command)) {
      throw new Error("请输入 limits、watch 或 probe。运行 npm run quota -- --help 查看用法。");
    }
    if ((values.model !== undefined && command !== "probe") || (values.seconds !== undefined && command !== "watch")) {
      throw new Error("--model 用于 probe，--seconds 用于 watch。");
    }
    const watchSeconds = Number(values.seconds ?? "30");
    if (command === "watch" && (!Number.isInteger(watchSeconds) || watchSeconds < 1 || watchSeconds > 300)) {
      throw new Error("--seconds 必须是 1 至 300 的整数。");
    }
    if (values.model !== undefined && !values.model.trim()) throw new Error("--model 不能为空。");
    const options = { cwd: await realpath(values.cwd ?? process.cwd()) };
    const codexVersion = checkVersion();
    const result = command === "probe"
      ? await probeRestart(options, values.model)
      : await inspectQuota(options, command === "watch" ? watchSeconds : 0);
    console.log(JSON.stringify({ codexVersion, platform: process.platform, ...result }, null, 2));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "探查失败。");
  process.exitCode = 1;
}
