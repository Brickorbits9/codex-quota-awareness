import { execFileSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve, sep } from "node:path";

export const expectedCodexVersion = "codex-cli 0.172.0-alpha.2";

function executableCandidates(command: string): string[]
{
  if (command.includes(sep) || command.includes("/"))
  {
    return [resolve(command)];
  }
  const names = process.platform === "win32" && !command.endsWith(".exe") ? [`${command}.exe`, command] : [command];
  return (process.env.PATH ?? "").split(delimiter).filter(Boolean).flatMap(directory =>
    names.map(name => resolve(directory, name)),
  );
}

export function resolveCodexRuntime(timeoutMs = 10_000): { binary: string; version: string }
{
  const configured = process.env.QUOTA_CODEX_BIN;
  const appDirectories = ["/Applications", join(homedir(), "Applications")];
  const appCandidates = process.platform === "darwin" ? appDirectories.flatMap(directory => [
    join(directory, "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex"),
    join(directory, "Codex.app", "Contents", "Resources", "codex"),
  ]) : [];
  const candidates = configured ? executableCandidates(configured) : [...executableCandidates("codex"), ...appCandidates];
  const deadline = Date.now() + timeoutMs;
  for (const binary of new Set(candidates))
  {
    const remainingMs = deadline - Date.now();
    if (remainingMs < 1) break;
    try
    {
      accessSync(binary, constants.X_OK);
      const version = execFileSync(binary, ["--version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: remainingMs,
        windowsHide: true,
      }).trim();
      if (/^codex-cli \S+$/.test(version))
      {
        return { binary, version };
      }
    }
    catch
    {
      continue;
    }
  }
  throw new Error("无法运行 Codex CLI，请检查 codex 或 QUOTA_CODEX_BIN。");
}

export function checkVersion({ version } = resolveCodexRuntime())
{
  if (version !== expectedCodexVersion)
  {
    throw new Error(`协议版本要求 ${expectedCodexVersion}，当前为 ${version}。`);
  }
  return version;
}
