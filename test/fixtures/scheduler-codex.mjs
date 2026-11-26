#!/usr/bin/env node
if (process.argv[2] === "--version") {
  console.log("codex-cli 0.172.0-alpha.2");
} else if (process.argv[2] === "app-server" && process.env.QUOTA_FIXTURE_DIR) {
  process.argv[2] = process.env.QUOTA_FIXTURE_DIR;
  await import("./scheduler-server.mjs");
} else {
  process.exitCode = 1;
}
