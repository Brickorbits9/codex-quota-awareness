import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { stateDirectory } from "./state.ts";

const checkpointFolder = "work-checkpoints";

export const workCheckpointInput = z.object(
{
  goal: z.string().trim().min(1).max(1500),
  completed: z.array(z.string().trim().min(1).max(1000)).max(12),
  nextStep: z.string().trim().min(1).max(2500),
  artifacts: z.array(z.string().trim().min(1).max(750)).max(12).optional(),
  verification: z.string().trim().max(2500).optional(),
}).strict();

export const checkpointReceipt = z.object(
{
  checkpointId: z.uuidv4(),
  savedAt: z.iso.datetime(),
});

export const workCheckpoint = workCheckpointInput.extend(checkpointReceipt.shape);
type WorkCheckpointInput = z.infer<typeof workCheckpointInput>;

export async function saveWorkCheckpoint(input: WorkCheckpointInput, directory = stateDirectory())
{
  const folder = join(directory, checkpointFolder);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const checkpointId = randomUUID();
  const savedAt = new Date().toISOString();
  const temp = join(folder, `.${checkpointId}.tmp`);
  const file = await open(temp, "wx", 0o600);
  try
  {
    try
    {
      await file.writeFile(JSON.stringify({ ...input, checkpointId, savedAt }), "utf8");
      await file.sync();
    }
    finally
    {
      await file.close();
    }
    await rename(temp, join(folder, `${checkpointId}.json`));
    return { checkpointId, savedAt };
  }
  catch (error)
  {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

export async function loadWorkCheckpoint(id: string, directory = stateDirectory())
{
  const checkpointId = checkpointReceipt.shape.checkpointId.parse(id);
  const file = join(directory, checkpointFolder, `${checkpointId}.json`);
  const record = workCheckpoint.parse(JSON.parse(await readFile(file, "utf8")));
  if (record.checkpointId !== checkpointId) throw new Error("检查点标识不匹配。");
  return record;
}
