import { execFileSync } from "node:child_process";

export const expectedCodexVersion = "codex-cli 0.172.0-alpha.2";
export const codexBinary = process.env.QUOTA_CODEX_BIN || "codex";

export function checkVersion() {
  let version;
  try {
    version = execFileSync(codexBinary, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    }).trim();
  } catch {
    throw new Error("无法运行 Codex CLI，请检查 codex 或 QUOTA_CODEX_BIN。");
  }
  if (version !== expectedCodexVersion) {
    throw new Error(`协议版本要求 ${expectedCodexVersion}，当前为 ${version}。`);
  }
  return version;
}
