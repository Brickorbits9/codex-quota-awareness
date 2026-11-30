import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolveCodexRuntime } from "../src/codex-version.ts";

try
{
  const { binary } = resolveCodexRuntime();
  mkdirSync(".generated", { recursive: true });
  execFileSync(binary, ["app-server", "generate-ts", "--out", ".generated"], {
    stdio: "inherit",
    timeout: 30_000,
  });
}
catch (error)
{
  console.error(error.message);
  process.exitCode = 1;
}
