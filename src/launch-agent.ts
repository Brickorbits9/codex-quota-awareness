import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { codexBinary, checkVersion } from "./codex-version.ts";

const label = "dev.codex.quota-awareness";
const cli = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./cli.ts" : "./cli.js", import.meta.url));
const plistPath = () => join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&apos;");

export function renderPlist(directory: string, binary: string, path: string, node = process.execPath, notify = false) {
  const str = (value: string) => `<string>${escape(value)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(label)}
  <key>ProgramArguments</key><array>${[node, cli, "serve", "--state-dir", directory].map(str).join("")}</array>
  <key>WorkingDirectory</key>${str(dirname(cli))}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ExitTimeOut</key><integer>45</integer>
  <key>EnvironmentVariables</key><dict><key>QUOTA_CODEX_BIN</key>${str(binary)}<key>PATH</key>${str(path)}${notify ? "<key>QUOTA_NOTIFY</key><string>1</string>" : ""}</dict>
  <key>StandardOutPath</key>${str(join(directory, "worker.log"))}
  <key>StandardErrorPath</key>${str(join(directory, "worker-error.log"))}
</dict>
</plist>
`;
}

function launchctl(args: string[]) {
  return execFileSync("/bin/launchctl", args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 10_000 });
}

export function installAgent(directory: string, printOnly: boolean, notify: boolean): string {
  if (printOnly) return renderPlist(directory, codexBinary, process.env.PATH ?? "/usr/bin:/bin", process.execPath, notify);
  if (process.platform !== "darwin") throw new Error("LaunchAgent 安装需要 macOS。");
  checkVersion();
  const binary = isAbsolute(codexBinary) ? codexBinary : codexBinary.includes("/") ? resolve(codexBinary) :
    execFileSync("/usr/bin/which", [codexBinary], { encoding: "utf8" }).trim();
  const path = plistPath();
  const domain = `gui/${process.getuid!()}`;
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const wasInstalled = existsSync(path);
  const plist = renderPlist(directory, binary, process.env.PATH ?? "/usr/bin:/bin", process.execPath, notify);
  if (wasInstalled && readFileSync(path, "utf8") !== plist) {
    throw new Error("已存在不同配置的 LaunchAgent。先卸载本插件的旧 LaunchAgent 再安装。");
  }
  if (!wasInstalled) writeFileSync(path, plist, { flag: "wx", mode: 0o600 });
  try {
    launchctl(["print", `${domain}/${label}`]);
  } catch {
    try {
      launchctl(["bootstrap", domain, path]);
    } catch {
      if (!wasInstalled) unlinkSync(path);
      throw new Error("LaunchAgent 启动失败，请在已登录的 macOS 桌面用户下运行。");
    }
  }
  return path;
}

export function uninstallAgent(): void {
  if (process.platform !== "darwin") throw new Error("LaunchAgent 卸载需要 macOS。");
  if (!existsSync(plistPath())) return;
  const target = `gui/${process.getuid!()}/${label}`;
  let loaded = true;
  try { launchctl(["print", target]); } catch { loaded = false; }
  if (loaded) launchctl(["bootout", target]);
  unlinkSync(plistPath());
}
