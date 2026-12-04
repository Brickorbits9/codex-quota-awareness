import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { patchQuotaSettings, readQuotaSettings } from "../src/settings.ts";
import { State } from "../src/state.ts";
import { loadWorkCheckpoint, saveWorkCheckpoint } from "../src/work-checkpoint.ts";

function tempDirectory(t: TestContext)
{
  const root = mkdtempSync(join(tmpdir(), "quota-state-privacy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("state writers protect new and historical databases in existing custom directories", async t =>
{
  const directory = join(tempDirectory(t), "state");
  mkdirSync(directory, { mode: 0o755 });
  const progress = { goal: "Private task", completed: ["Verified work"], nextStep: "Continue the task" };
  const receipt = await saveWorkCheckpoint(progress, directory);
  patchQuotaSettings({ fiveHourPercent: 12 }, directory);
  const state = new State(directory);
  await state.exclusive(async () => true);
  const stateFile = join(directory, "state.sqlite");
  const settingsFile = join(directory, "quota-settings.sqlite");
  const checkpointFile = join(directory, "work-checkpoints", "checkpoints.sqlite");
  const files = [stateFile, settingsFile, checkpointFile, join(directory, "worker.sqlite")];
  for (const file of files)
  {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    chmodSync(file, 0o644);
  }
  for (const suffix of ["-wal", "-shm"])
  {
    assert.equal(statSync(`${stateFile}${suffix}`).mode & 0o777, 0o600);
    chmodSync(`${stateFile}${suffix}`, 0o644);
  }
  const reopened = new State(directory);
  try
  {
    await reopened.exclusive(async () => true);
    patchQuotaSettings({ sevenDayPercent: 14 }, directory);
    assert.deepEqual(await saveWorkCheckpoint(progress, directory), receipt);
    assert.deepEqual(await loadWorkCheckpoint(receipt.checkpointId, directory), { ...progress, ...receipt });
    assert.deepEqual(readQuotaSettings(directory), { enabled: true, fiveHourPercent: 12, sevenDayPercent: 14, autoResume: true });
    for (const file of [...files, `${stateFile}-wal`, `${stateFile}-shm`])
    {
      assert.equal(statSync(file).mode & 0o777, 0o600);
    }
  }
  finally
  {
    reopened.close();
    state.close();
  }
});

test("a legacy settings database preserves custom thresholds when automatic recovery is changed", t =>
{
  const directory = tempDirectory(t);
  const database = new DatabaseSync(join(directory, "quota-settings.sqlite"));
  database.exec(`CREATE TABLE quota_settings (
    id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL, five_hour INTEGER NOT NULL, seven_day INTEGER NOT NULL
  ) STRICT;
  INSERT INTO quota_settings VALUES (1, 0, 14, 23);`);
  database.close();
  assert.deepEqual(readQuotaSettings(directory), { enabled: false, fiveHourPercent: 14, sevenDayPercent: 23, autoResume: true });
  assert.deepEqual(patchQuotaSettings({ autoResume: false }, directory),
    { enabled: false, fiveHourPercent: 14, sevenDayPercent: 23, autoResume: false });
  assert.equal(patchQuotaSettings({ fiveHourPercent: 9 }, directory).autoResume, false);
});

test("run rejects in-repository state paths before writing files", t =>
{
  const root = tempDirectory(t);
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q");
  writeFileSync(join(repo, "README.md"), "Original\n");
  git("add", "README.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "base");
  const link = join(root, "repo-link");
  symlinkSync(repo, link);
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const plan = fileURLToPath(new URL("../examples/two-step.json", import.meta.url));
  const register = (directory: string) => spawnSync(process.execPath,
    [cli, "run", plan, "--cwd", repo, "--state-dir", directory, "--enqueue"], { encoding: "utf8" });
  for (const directory of [repo, join(repo, "state"), join(link, "state", "nested")])
  {
    const result = register(directory);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /调度状态目录须位于 Git 项目之外/);
  }
  assert.equal(git("status", "--porcelain"), "");
  const safeDirectory = join(root, "repo-state", "nested");
  assert.equal(register(safeDirectory).status, 0);
  assert.equal(existsSync(join(safeDirectory, "state.sqlite")), true);
});

test("a second local connection keeps the original worker lock visible across processes", async t =>
{
  const directory = tempDirectory(t);
  const state = new State(directory);
  const stateModule = new URL("../src/state.ts", import.meta.url).href;
  const script = `
    import { State } from ${JSON.stringify(stateModule)};
    const state = new State(process.argv[1]);
    try
    {
      const acquired = await state.exclusive(async () => true);
      process.stdout.write(acquired ? "acquired" : "locked");
    }
    finally
    {
      state.close();
    }
  `;
  try
  {
    await state.exclusive(async () =>
    {
      assert.equal(await state.exclusive(async () => true), undefined);
      const probe = spawnSync(process.execPath, ["--input-type=module", "--eval", script, directory],
        { encoding: "utf8", timeout: 5000 });
      assert.equal(probe.status, 0, probe.stderr);
      assert.equal(probe.stdout, "locked");
    });
  }
  finally
  {
    state.close();
  }
});
