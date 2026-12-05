import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCodexRuntime } from "../../src/codex-version.ts";
import { readQuotaPolicy } from "../../src/quota-policy.ts";
import { exportResearchEvents, startResearchRun, stopResearchRun } from "../../src/research-events.ts";
import { patchQuotaSettings } from "../../src/settings.ts";

const root = mkdtempSync(join(tmpdir(), "quota-monitoring-pilot-"));
const directory = join(root, "state");
try
{
  const { version } = resolveCodexRuntime();
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  startResearchRun(directory, { source: "live", commit });
  const first = await readQuotaPolicy("low", { directory, timeoutMs: 12_000 });
  if (first.status === "continue" || first.status === "short")
  {
    await readQuotaPolicy("low", { directory, timeoutMs: 12_000 });
  }
  patchQuotaSettings({ enabled: false }, directory);
  await readQuotaPolicy("low", { directory, timeoutMs: 12_000 });
  stopResearchRun(directory);
  console.log(JSON.stringify({
    schemaVersion: 1, type: "pilot", source: "live", codexVersion: version, gitCommit: commit,
    modelTurnRequests: 0, scope: "cold read, immediate repeated check, disabled check",
  }));
  for (const event of exportResearchEvents(directory)) console.log(JSON.stringify(event));
}
finally
{
  rmSync(root, { recursive: true, force: true });
}
