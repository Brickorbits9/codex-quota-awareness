import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { codexBinary, checkVersion } from "../src/codex-version.ts";

try {
  checkVersion();
  mkdirSync(".generated", { recursive: true });
  execFileSync(codexBinary, ["app-server", "generate-ts", "--out", ".generated"], {
    stdio: "inherit",
    timeout: 30_000,
  });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
