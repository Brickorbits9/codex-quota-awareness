import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("installing an upgrade preserves disabled Codex registrations and refreshes the plugin cache", {
  skip: process.platform === "win32",
}, t =>
{
  const directory = mkdtempSync(join(tmpdir(), "quota-installer-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const prefix = join(directory, "test's prefix");
  const state = join(directory, "test's state");
  const codexDirectory = join(directory, "codex");
  const commands = join(directory, "commands");
  const plugin = fileURLToPath(new URL("../plugins/quota-awareness", import.meta.url));
  const packagePlugin = join(prefix, "lib", "node_modules", "codex-quota-awareness", "plugins", "quota-awareness");
  const cache = join(codexDirectory, "plugins", "cache", "quota-awareness-local", "quota-awareness");
  const manifest = join(".codex-plugin", "plugin.json");
  const currentManifest = readFileSync(join(plugin, manifest), "utf8");
  const { version } = JSON.parse(currentManifest);
  const config = join(codexDirectory, "config.toml");
  const originalConfig = '[plugins."quota-awareness@quota-awareness-local"]\nenabled = false\n\n[mcp_servers.quota-awareness]\ncommand = "/usr/bin/false"\nenabled = false\n';

  mkdirSync(commands);
  mkdirSync(join(prefix, "bin"), { recursive: true });
  mkdirSync(join(cache, "0.0.1"), { recursive: true });
  cpSync(plugin, packagePlugin, { recursive: true });
  writeFileSync(config, originalConfig);
  writeFileSync(join(prefix, "bin", "quota-awareness-mcp"), "");
  writeFileSync(join(commands, "npm"), `#!/bin/sh\nif [ "$1" = pack ]; then printf '%s\\n' '[{"filename":"release.tgz"}]'; fi\n`, { mode: 0o700 });
  const codex = join(commands, "codex");
  writeFileSync(codex, `#!/bin/sh\nif [ "$1" != --version ]; then exit 93; fi\nprintf '%s\\n' 'codex-cli 0.172.0-alpha.2'\n`, { mode: 0o700 });

  const installer = fileURLToPath(new URL("../scripts/install.mjs", import.meta.url));
  const args = [installer, "--prefix", prefix, "--preserve-disabled"];
  const env = {
    ...process.env,
    CODEX_HOME: codexDirectory,
    QUOTA_CODEX_BIN: codex,
    QUOTA_STATE_DIR: state,
    PATH: [commands, process.env.PATH ?? ""].join(delimiter),
  };
  execFileSync(process.execPath, args, { env });
  execFileSync(process.execPath, args, { env });

  assert.equal(readFileSync(config, "utf8"), originalConfig);
  assert.equal(readFileSync(join(cache, version, manifest), "utf8"), currentManifest);
  const packageMcp = JSON.parse(readFileSync(join(packagePlugin, ".mcp.json"), "utf8"));
  const cachedMcp = JSON.parse(readFileSync(join(cache, version, ".mcp.json"), "utf8"));
  assert.deepEqual(cachedMcp, packageMcp);
  assert.equal(cachedMcp.mcpServers["quota-awareness-settings"].command, process.execPath);
  assert.deepEqual(cachedMcp.mcpServers["quota-awareness-settings"].args, [join(prefix, "bin", "quota-awareness-mcp"), "desktop-settings"]);
  assert.deepEqual(cachedMcp.mcpServers["quota-awareness-settings"].env, { QUOTA_STATE_DIR: state });
  const hook = JSON.parse(readFileSync(join(cache, version, "hooks", "hooks.json"), "utf8"));
  const quotaCli = join(prefix, "bin", "quota-awareness");
  writeFileSync(quotaCli, "console.log(JSON.stringify(process.argv.slice(2)));\n");
  const output = execFileSync("/bin/sh", ["-c", hook.hooks.UserPromptSubmit[0].hooks[0].command], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(output), ["hook-context", "--state-dir", state]);
  assert.deepEqual(readdirSync(cache).sort(), ["0.0.1", version].sort());

  const tarball = join(directory, "release.tgz");
  const npmCalls = join(directory, "npm.calls");
  writeFileSync(tarball, "candidate package");
  writeFileSync(join(commands, "npm"), '#!/bin/sh\nfor arg do archive="$arg"; done\ncp "$archive" "$QUOTA_TEST_NPM_CALLS"\n', { mode: 0o700 });
  const verify = [installer, "--prefix", prefix, "--mcp-only", "--preserve-disabled", "--tarball", tarball, "--sha256"];
  const digest = createHash("sha256").update(readFileSync(tarball)).digest("hex");
  assert.throws(() => execFileSync(process.execPath, [...verify, "0".repeat(64)], { env, stdio: "pipe" }),
    /SHA-256 校验失败/);
  execFileSync(process.execPath, [...verify, digest], { env: { ...env, QUOTA_TEST_NPM_CALLS: npmCalls } });
  assert.equal(readFileSync(npmCalls, "utf8"), readFileSync(tarball, "utf8"));
});
