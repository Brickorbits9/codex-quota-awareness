import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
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
