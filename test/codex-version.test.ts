import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

function resolveWithEnvironment(env: NodeJS.ProcessEnv)
{
  const source = new URL("../src/codex-version.ts", import.meta.url).href;
  return execFileSync(process.execPath, [
    "--input-type=module", "--eval",
    `import { resolveCodexRuntime } from ${JSON.stringify(source)}; console.log(JSON.stringify(resolveCodexRuntime()));`,
  ], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

test("runtime resolution skips a broken Codex wrapper and honors a working override", {
  skip: process.platform === "win32",
}, t =>
{
  const directory = mkdtempSync(join(tmpdir(), "quota-runtime-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const broken = join(directory, "broken");
  const working = join(directory, "working");
  mkdirSync(broken);
  mkdirSync(working);
  writeFileSync(join(broken, "codex"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const binary = join(working, "codex");
  const version = "codex-cli 0.171.0-alpha.13.2";
  writeFileSync(binary, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, { mode: 0o700 });

  const env: NodeJS.ProcessEnv = { ...process.env, PATH: [broken, working].join(delimiter) };
  delete env.QUOTA_CODEX_BIN;
  assert.deepEqual(JSON.parse(resolveWithEnvironment(env)), { binary, version });
  assert.deepEqual(JSON.parse(resolveWithEnvironment({ ...env, QUOTA_CODEX_BIN: binary })), { binary, version });
  assert.throws(() => resolveWithEnvironment({ ...env, QUOTA_CODEX_BIN: join(broken, "codex") }));
});
