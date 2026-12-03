import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { stateDirectory } from "./state.ts";

const checkpointFolder = "work-checkpoints";
const checkpointDatabase = "checkpoints.sqlite";

const checkpointFields = z.object(
{
  goal: z.string().trim().min(1).max(1500),
  completed: z.array(z.string().trim().min(1).max(1000)).max(12),
  nextStep: z.string().trim().min(1).max(2500),
  artifacts: z.array(z.string().trim().min(1).max(750)).max(12).optional(),
  verification: z.string().trim().max(2500).optional(),
}).strict();

export const workCheckpointInput = checkpointFields.refine(input =>
  input.completed.length > 0 || Boolean(input.artifacts?.length || input.verification),
{ message: "请记录已完成的事项、已有产物或验证结果。" });

export const checkpointReceipt = z.object(
{
  checkpointId: z.uuidv4(),
  savedAt: z.iso.datetime(),
});

export const workCheckpoint = checkpointFields.extend(checkpointReceipt.shape);
type WorkCheckpointInput = z.infer<typeof workCheckpointInput>;

export async function saveWorkCheckpoint(input: WorkCheckpointInput, directory = stateDirectory())
{
  const payload = JSON.stringify(workCheckpointInput.parse(input));
  const folder = join(directory, checkpointFolder);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, checkpointDatabase);
  const file = await open(path, "a", 0o600);
  await file.close();
  const database = new DatabaseSync(path, { timeout: 3000 });
  try
  {
    database.exec(`CREATE TABLE IF NOT EXISTS work_checkpoints (
      id TEXT PRIMARY KEY, saved_at TEXT NOT NULL, payload TEXT NOT NULL UNIQUE
    ) STRICT`);
    const inserted = database.prepare(`
      INSERT INTO work_checkpoints VALUES (?, ?, ?)
      ON CONFLICT (payload) DO NOTHING RETURNING id AS checkpointId, saved_at AS savedAt
    `).get(randomUUID(), new Date().toISOString(), payload);
    const receipt = inserted ?? database.prepare(`
      SELECT id AS checkpointId, saved_at AS savedAt FROM work_checkpoints WHERE payload = ?
    `).get(payload);
    return checkpointReceipt.parse(receipt);
  }
  finally
  {
    database.close();
  }
}

export async function loadWorkCheckpoint(id: string, directory = stateDirectory())
{
  const checkpointId = checkpointReceipt.shape.checkpointId.parse(id);
  const folder = join(directory, checkpointFolder);
  const legacy = join(folder, `${checkpointId}.json`);
  const path = join(folder, checkpointDatabase);
  if (!existsSync(legacy) && existsSync(path))
  {
    const database = new DatabaseSync(path, { readOnly: true, timeout: 3000 });
    try
    {
      const row = database.prepare("SELECT payload, saved_at AS savedAt FROM work_checkpoints WHERE id = ?")
        .get(checkpointId);
      if (row)
      {
        const fields = JSON.parse(z.string().parse(row.payload));
        return workCheckpoint.parse({ ...fields, checkpointId, savedAt: row.savedAt });
      }
    }
    finally
    {
      database.close();
    }
  }
  const record = workCheckpoint.parse(JSON.parse(await readFile(legacy, "utf8")));
  if (record.checkpointId !== checkpointId) throw new Error("检查点标识不匹配。");
  return record;
}
