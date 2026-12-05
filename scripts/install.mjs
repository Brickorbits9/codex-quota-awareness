import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const project = fileURLToPath(new URL("..", import.meta.url));
const sourceRuntime = new URL("../src/codex-version.ts", import.meta.url);
const { resolveCodexRuntime } = await import(existsSync(sourceRuntime) ? sourceRuntime.href : new URL("../dist/src/codex-version.js", import.meta.url).href);

function runNpm(args, options)
{
  return execFileSync("npm", args, { cwd: project, stdio: "inherit", ...options });
}

function refreshInstalledPlugin(packageDirectory, codexDirectory)
{
  const cache = join(codexDirectory, "plugins", "cache", "quota-awareness-local", "quota-awareness");
  if (!existsSync(cache)) return;

  const source = join(packageDirectory, "plugins", "quota-awareness");
  const { version } = JSON.parse(readFileSync(join(source, ".codex-plugin", "plugin.json"), "utf8"));
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version))
  {
    throw new Error("插件版本无效。");
  }

  const destination = join(cache, version);
  if (existsSync(destination)) return;

  const staging = mkdtempSync(join(cache, ".quota-awareness-"));
  try
  {
    const stagedPlugin = join(staging, "plugin");
    cpSync(source, stagedPlugin, { recursive: true });
    renameSync(stagedPlugin, destination);
  }
  catch (error)
  {
    if (!(["EEXIST", "ENOTEMPTY"].includes(error.code) && existsSync(destination))) throw error;
  }
  finally
  {
    rmSync(staging, { recursive: true, force: true });
  }
}

function writePluginConfig(file, value)
{
  const staged = mkdtempSync(join(dirname(file), ".quota-install-"));
  try
  {
    const temporaryFile = join(staged, "config.json");
    writeFileSync(temporaryFile, JSON.stringify(value, null, 2) + "\n");
    renameSync(temporaryFile, file);
  }
  finally
  {
    rmSync(staged, { recursive: true, force: true });
  }
}

function shellArgument(value)
{
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function configurePlugin(packageDirectory, prefix)
{
  const quotaDirectory = process.env.QUOTA_STATE_DIR && resolve(process.env.QUOTA_STATE_DIR);
  const file = join(packageDirectory, "plugins", "quota-awareness", ".mcp.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  const server = config.mcpServers["quota-awareness-settings"];
  server.command = process.execPath;
  server.args = [join(prefix, "bin", "quota-awareness-mcp"), "desktop-settings"];
  if (quotaDirectory)
  {
    server.env = { QUOTA_STATE_DIR: quotaDirectory };
  }

  const hooksFile = join(packageDirectory, "plugins", "quota-awareness", "hooks", "hooks.json");
  const hooksConfig = JSON.parse(readFileSync(hooksFile, "utf8"));
  const cli = join(prefix, "bin", "quota-awareness");
  const args = [process.execPath, cli, "hook-context", ...(quotaDirectory ? ["--state-dir", quotaDirectory] : [])];
  const hookCommand = `if test -r ${shellArgument(cli)}; then ${args.map(shellArgument).join(" ")}; fi`;
  for (const group of Object.values(hooksConfig.hooks).flat())
  {
    for (const hook of group.hooks) hook.command = hookCommand;
  }
  writePluginConfig(file, config);
  writePluginConfig(hooksFile, hooksConfig);
}

function install()
{
  const { values } = parseArgs({
    options: {
      prefix: { type: "string", default: join(homedir(), ".local") },
      "mcp-only": { type: "boolean" },
      "preserve-disabled": { type: "boolean" },
      "tarball": { type: "string" },
      sha256: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help)
  {
    console.log("用法 node scripts/install.mjs [--prefix <npm 安装路径>] [--mcp-only] [--preserve-disabled] [--tarball <发布包> [--sha256 <SHA-256>]]");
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
  let verifiedTarball;
  if (values.sha256 !== undefined)
  {
    if (!values.tarball || !/^[a-f0-9]{64}$/i.test(values.sha256))
    {
      throw new Error("--sha256 需要与 --tarball 一起使用，并提供 64 位十六进制摘要。");
    }
    verifiedTarball = readFileSync(resolve(values.tarball));
    const digest = createHash("sha256").update(verifiedTarball).digest("hex");
    if (digest !== values.sha256.toLowerCase())
    {
      throw new Error("安装包 SHA-256 校验失败。");
    }
  }

  const runtime = resolveCodexRuntime();
  const prefix = resolve(values.prefix);
  const packageDirectory = join(prefix, "lib", "node_modules", "codex-quota-awareness");
  const environment = { ...process.env, QUOTA_CODEX_BIN: runtime.binary };
  const packagingDirectory = mkdtempSync(join(tmpdir(), "quota-awareness-install-"));
  try
  {
    let tarball = values.tarball && resolve(values.tarball);
    if (verifiedTarball)
    {
      tarball = join(packagingDirectory, "verified.tgz");
      writeFileSync(tarball, verifiedTarball, { mode: 0o600 });
    }
    if (!tarball)
    {
      runNpm(["ci", "--no-audit", "--no-fund"]);
      runNpm(["run", "protocol"], { env: environment });
      runNpm(["run", "build"]);
      const files = JSON.parse(runNpm(["pack", "--json", "--pack-destination", packagingDirectory], {
        stdio: ["ignore", "pipe", "inherit"],
        encoding: "utf8",
      }));
      tarball = join(packagingDirectory, files[0].filename);
    }
    runNpm(["install", "--global", "--prefix", prefix, "--no-audit", "--no-fund", tarball]);

    const command = join(prefix, "bin", "quota-awareness-mcp");
    accessSync(command, constants.R_OK);
    if (!values["mcp-only"]) configurePlugin(packageDirectory, prefix);
    if (values["preserve-disabled"])
    {
      if (!values["mcp-only"])
      {
        refreshInstalledPlugin(packageDirectory, resolve(process.env.CODEX_HOME || join(homedir(), ".codex")));
      }
      console.log("已升级额度感知文件，Codex 插件和 MCP 开关沿用原配置。");
      return;
    }

    const codexEnvironment = ["--env", `QUOTA_CODEX_BIN=${runtime.binary}`];
    if (process.env.CODEX_HOME)
    {
      environment.CODEX_HOME = resolve(process.env.CODEX_HOME);
      codexEnvironment.push("--env", `CODEX_HOME=${environment.CODEX_HOME}`);
    }
    if (process.env.QUOTA_STATE_DIR)
    {
      codexEnvironment.push("--env", `QUOTA_STATE_DIR=${resolve(process.env.QUOTA_STATE_DIR)}`);
    }
    const codexOptions = { cwd: project, env: environment, stdio: "inherit" };
    execFileSync(runtime.binary, [
      "mcp", "add", "quota-awareness", ...codexEnvironment, "--", process.execPath, command,
      values["mcp-only"] ? "stdio" : "stdio-compat",
    ], codexOptions);
    if (!values["mcp-only"])
    {
      execFileSync(runtime.binary, ["plugin", "marketplace", "add", packageDirectory], codexOptions);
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
