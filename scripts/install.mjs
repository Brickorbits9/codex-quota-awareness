import { execFileSync } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { resolveCodexRuntime } from "../src/codex-version.ts";

const project = fileURLToPath(new URL("..", import.meta.url));

function runNpm(args, options)
{
  return execFileSync("npm", args, { cwd: project, stdio: "inherit", ...options });
}

function install()
{
  const { values } = parseArgs({
    options: {
      prefix: { type: "string", default: join(homedir(), ".local") },
      "mcp-only": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help)
  {
    console.log("用法 node scripts/install.mjs [--prefix <npm 安装路径>] [--mcp-only]");
    return;
  }
  if (process.platform === "win32")
  {
    throw new Error("此安装脚本支持 macOS 和 Linux。");
  }
  if (!values.prefix.trim())
  {
    throw new Error("--prefix 不能为空。");
  }

  const runtime = resolveCodexRuntime();
  const prefix = resolve(values.prefix);
  const environment = { ...process.env, QUOTA_CODEX_BIN: runtime.binary };
  const packagingDirectory = mkdtempSync(join(tmpdir(), "quota-awareness-install-"));
  try
  {
    runNpm(["ci", "--no-audit", "--no-fund"]);
    runNpm(["run", "protocol"], { env: environment });
    runNpm(["run", "build"]);
    const files = JSON.parse(runNpm(["pack", "--json", "--pack-destination", packagingDirectory], {
      stdio: ["ignore", "pipe", "inherit"],
      encoding: "utf8",
    }));
    const tarball = join(packagingDirectory, files[0].filename);
    runNpm(["install", "--global", "--prefix", prefix, "--no-audit", "--no-fund", tarball]);

    const command = join(prefix, "bin", "quota-awareness-mcp");
    accessSync(command, constants.R_OK);
    const codexEnvironment = ["--env", `QUOTA_CODEX_BIN=${runtime.binary}`];
    if (process.env.CODEX_HOME)
    {
      environment.CODEX_HOME = resolve(process.env.CODEX_HOME);
      codexEnvironment.push("--env", `CODEX_HOME=${environment.CODEX_HOME}`);
    }
    const codexOptions = { cwd: project, env: environment, stdio: "inherit" };
    execFileSync(runtime.binary, [
      "mcp", "add", "quota-awareness", ...codexEnvironment, "--", process.execPath, command,
    ], codexOptions);
    if (!values["mcp-only"])
    {
      const marketplace = join(prefix, "lib", "node_modules", "codex-quota-awareness");
      execFileSync(runtime.binary, ["plugin", "marketplace", "add", marketplace], codexOptions);
      execFileSync(runtime.binary, ["plugin", "add", "quota-awareness@quota-awareness-local"], codexOptions);
      console.log("请在 Codex 设置的 Hooks 中审核额度感知命令，启用自动额度信号。");
    }
    console.log(`已安装额度感知 MCP。CLI 位于 ${join(prefix, "bin")}。`);
  }
  finally
  {
    rmSync(packagingDirectory, { recursive: true, force: true });
  }
}

try
{
  install();
}
catch (error)
{
  console.error(error.message);
  process.exitCode = 1;
}
