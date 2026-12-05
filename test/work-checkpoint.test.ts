import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadWorkCheckpoint, saveWorkCheckpoint } from "../src/work-checkpoint.ts";

const execFileAsync = promisify(execFile);
const progress = {
  goal: "核对资料",
  completed: ["核对目录"],
  nextStep: "复核缺失条目",
  artifacts: ["核对记录.md"],
  verification: "现有条目已通过复核",
};

async function makeDirectory(t: TestContext)
{
  const directory = await mkdtemp(join(tmpdir(), "quota-work-checkpoint-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("concurrent process retries save one receipt for the same progress", async t =>
{
  const directory = await makeDirectory(t);
  const file = new URL("../src/work-checkpoint.ts", import.meta.url).href;
  const code = `
    import { saveWorkCheckpoint } from ${JSON.stringify(file)};
    const result = await saveWorkCheckpoint(JSON.parse(process.argv[2]), process.argv[1]);
    process.stdout.write(JSON.stringify(result));
  `;
  const save = async () =>
  {
    const result = await execFileAsync(process.execPath, [
      "--input-type=module", "--eval", code, directory, JSON.stringify(progress),
    ]);
    return JSON.parse(result.stdout);
  };
  const [first, second] = await Promise.all([save(), save()]);
  assert.deepEqual(second, first);
  const reordered = Object.fromEntries(Object.entries(progress).reverse()) as typeof progress;
  assert.deepEqual(await saveWorkCheckpoint(reordered, directory), first);
  assert.deepEqual(await loadWorkCheckpoint(first.checkpointId, directory), { ...progress, ...first });
  const continued = { ...progress, nextStep: "提交复核记录" };
  const next = await saveWorkCheckpoint(continued, directory);
  assert.notEqual(next.checkpointId, first.checkpointId);
  assert.deepEqual(await loadWorkCheckpoint(next.checkpointId, directory), { ...continued, ...next });
});

test("empty saves are rejected while historical receipts stay loadable", async t =>
{
  const directory = await makeDirectory(t);
  const draft = { goal: progress.goal, completed: [], nextStep: progress.nextStep };
  await assert.rejects(saveWorkCheckpoint(draft, directory), /已完成的事项/);
  const folder = join(directory, "work-checkpoints");
  await mkdir(folder);
  const legacy = { ...draft, checkpointId: randomUUID(), savedAt: new Date().toISOString() };
  await writeFile(join(folder, `${legacy.checkpointId}.json`), JSON.stringify(legacy));
  assert.deepEqual(await loadWorkCheckpoint(legacy.checkpointId, directory), legacy);
  await saveWorkCheckpoint(progress, directory);
  assert.deepEqual(await loadWorkCheckpoint(legacy.checkpointId, directory), legacy);
});

test("historical SQLite rows retain their receipts and seal on a matching save", async t =>
{
  const directory = await makeDirectory(t);
  const folder = join(directory, "work-checkpoints");
  await mkdir(folder);
  const path = join(folder, "checkpoints.sqlite");
  const original = { checkpointId: randomUUID(), savedAt: new Date().toISOString() };
  const historical = new DatabaseSync(path);
  try
  {
    historical.exec(`CREATE TABLE work_checkpoints (
      id TEXT PRIMARY KEY, saved_at TEXT NOT NULL, payload TEXT NOT NULL UNIQUE
    ) STRICT`);
    historical.prepare("INSERT INTO work_checkpoints VALUES (?, ?, ?)")
      .run(original.checkpointId, original.savedAt, JSON.stringify(progress));
  }
  finally
  {
    historical.close();
  }
  assert.deepEqual(await loadWorkCheckpoint(original.checkpointId, directory), { ...progress, ...original });
  assert.deepEqual(await saveWorkCheckpoint(progress, directory), original);
  const migrated = new DatabaseSync(path);
  try
  {
    const entry = migrated.prepare("SELECT format_version, payload_hash FROM work_checkpoints").get();
    assert.equal(entry?.format_version, 1);
    assert.match(String(entry?.payload_hash), /^[0-9a-f]{64}$/);
  }
  finally
  {
    migrated.close();
  }
});

test("a corrupt SQLite record is detected even if a historical file has the same ID", async t =>
{
  const directory = await makeDirectory(t);
  const receipt = await saveWorkCheckpoint(progress, directory);
  const folder = join(directory, "work-checkpoints");
  await writeFile(join(folder, `${receipt.checkpointId}.json`), JSON.stringify({ ...progress, ...receipt }));
  const database = new DatabaseSync(join(folder, "checkpoints.sqlite"));
  try
  {
    database.prepare("UPDATE work_checkpoints SET payload = ? WHERE id = ?")
      .run(JSON.stringify({ ...progress, nextStep: "不同的有效内容" }), receipt.checkpointId);
  }
  finally
  {
    database.close();
  }
  await assert.rejects(loadWorkCheckpoint(receipt.checkpointId, directory), { code: "corrupt" });
  await assert.rejects(loadWorkCheckpoint(randomUUID(), directory), { code: "not_found" });
});

test("failed SQLite writes leave previous progress intact without creating a receipt", async t =>
{
  const directory = await makeDirectory(t);
  const receipt = await saveWorkCheckpoint(progress, directory);
  const path = join(directory, "work-checkpoints", "checkpoints.sqlite");
  const database = new DatabaseSync(path);
  try
  {
    database.exec("CREATE TRIGGER simulatedWriteFailure BEFORE INSERT ON work_checkpoints BEGIN SELECT RAISE(ABORT, 'injected write failure'); END;");
    await assert.rejects(saveWorkCheckpoint({ ...progress, nextStep: "重试新进度" }, directory), /injected write failure/);
    assert.equal(database.prepare("SELECT count(*) AS count FROM work_checkpoints").get()?.count, 1);
    assert.deepEqual(await loadWorkCheckpoint(receipt.checkpointId, directory), { ...progress, ...receipt });
  }
  finally
  {
    database.close();
  }
});

test("a symbolic link is refused by the read-only SQLite path", async t =>
{
  const directory = await makeDirectory(t);
  const other = await makeDirectory(t);
  const receipt = await saveWorkCheckpoint(progress, other);
  const folder = join(directory, "work-checkpoints");
  await mkdir(folder);
  await symlink(join(other, "work-checkpoints", "checkpoints.sqlite"), join(folder, "checkpoints.sqlite"));
  await assert.rejects(loadWorkCheckpoint(receipt.checkpointId, directory), { code: "unavailable" });
});

test("checkpoint CLI verifies selected workspace files and reports missing evidence", async t =>
{
  const directory = await makeDirectory(t);
  const work = await makeDirectory(t);
  const contents = "已核对";
  const path = "核对记录.md";
  const sha256 = createHash("sha256").update(contents).digest("hex");
  await writeFile(join(work, path), contents);
  const receipt = await saveWorkCheckpoint({ ...progress, taskId: "one", stage: "复核",
    context: { conversationId: "original" }, artifactIntegrity: [{ path, sha256 }] }, directory);
  const other = await saveWorkCheckpoint({ ...progress, taskId: "two" }, directory);
  assert.notEqual(receipt.checkpointId, other.checkpointId);
  await assert.rejects(saveWorkCheckpoint({ ...progress, artifactIntegrity: [{ path: "../记录.md", sha256 }] }, directory));
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const verify = (id: string, status: string, artifactStatus?: string) =>
  {
    const result = spawnSync(process.execPath, [cli, "checkpoint", "verify", id, "--cwd", work, "--state-dir", directory],
      { encoding: "utf8" });
    assert.equal(result.status, status === "verified" ? 0 : 1, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { status, artifacts: artifactStatus ? [{ path, status: artifactStatus }] : [] });
  };
  verify(receipt.checkpointId, "verified", "verified");
  verify(other.checkpointId, "unverified");
  await writeFile(join(work, path), "内容已经变化");
  verify(receipt.checkpointId, "inconsistent", "changed");
  await rm(join(work, path));
  verify(receipt.checkpointId, "inconsistent", "missing");
  await writeFile(join(directory, path), contents);
  await symlink(join(directory, path), join(work, path));
  verify(receipt.checkpointId, "inconsistent", "unreadable");
});
