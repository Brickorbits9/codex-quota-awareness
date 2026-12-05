import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { lstat, mkdir, open, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { stateDirectory } from "./state.ts";
import { openReadOnlyStateDatabase, openStateDatabase } from "./state-database.ts";

const checkpointFolder = "work-checkpoints";
const checkpointDatabase = "checkpoints.sqlite";
const databaseVersion = 1;
const checkpointFormatVersion = 1;
const safeReadFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const shortText = z.string().trim().min(1).max(1000);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const relativePath = z.string().min(1).max(750).refine(path =>
  !/[\\:\u0000-\u001f\u007f]/u.test(path) && path.split("/").every(part => part && part !== "." && part !== ".."),
{ message: "产物路径必须是工作目录内的相对路径。" });

const artifactManifest = z.array(z.strictObject(
{
  path: relativePath,
  sha256,
})).min(1).max(24).refine(artifacts => new Set(artifacts.map(artifact => artifact.path)).size === artifacts.length,
{ message: "产物校验清单不能包含重复路径。" });

const checkpointFields = z.strictObject(
{
  goal: z.string().trim().min(1).max(1500),
  completed: z.array(shortText).max(12),
  nextStep: z.string().trim().min(1).max(2500),
  artifacts: z.array(z.string().trim().min(1).max(750)).max(12).optional(),
  verification: z.string().trim().max(2500).optional(),
  taskId: shortText.optional(),
  stage: shortText.optional(),
  unfinished: z.array(shortText).max(12).optional(),
  knownIssues: z.array(shortText).max(12).optional(),
  context: z.strictObject(
  {
    accountId: shortText.optional(),
    workspaceId: shortText.optional(),
    conversationId: shortText.optional(),
    workingDirectory: shortText.optional(),
    git: z.strictObject(
    {
      commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).optional(),
      branch: shortText.optional(),
      worktree: shortText.optional(),
    }).optional(),
  }).optional(),
  recoveryRequirements: z.array(shortText).max(12).optional(),
  artifactIntegrity: artifactManifest.optional(),
});

export const workCheckpointInput = checkpointFields.refine(input =>
  input.completed.length > 0 || Boolean(input.artifacts?.length || input.artifactIntegrity?.length || input.verification),
{ message: "请记录已完成的事项、已有产物或验证结果。" });

export const checkpointReceipt = z.object(
{
  checkpointId: z.uuidv4(),
  savedAt: z.iso.datetime(),
});

export const workCheckpoint = checkpointFields.extend(checkpointReceipt.shape);
type WorkCheckpointInput = z.infer<typeof workCheckpointInput>;

const checkpointErrors =
{
  not_found: "当前状态目录没有该检查点。",
  corrupt: "检查点完整性校验失败或格式损坏。",
  unavailable: "无法读取检查点存储。",
} as const;

export class WorkCheckpointError extends Error
{
  readonly code: keyof typeof checkpointErrors;

  constructor(code: keyof typeof checkpointErrors, options?: ErrorOptions)
  {
    super(checkpointErrors[code], options);
    this.code = code;
  }
}

function checkCheckpointFolder(folder: string)
{
  const entry = lstatSync(folder, { throwIfNoEntry: false });
  if (!entry) return false;
  if (!entry.isDirectory() || (entry.mode & 0o022) || (process.geteuid && entry.uid !== process.geteuid()))
  {
    throw new WorkCheckpointError("unavailable");
  }
  return true;
}

function readDatabaseVersion(database: DatabaseSync)
{
  const version = database.prepare("PRAGMA user_version").get()?.user_version;
  if (version !== 0 && version !== databaseVersion) throw new WorkCheckpointError("unavailable");
  return version;
}

function initializeDatabase(database: DatabaseSync)
{
  if (readDatabaseVersion(database) !== 0) return;
  database.exec(`CREATE TABLE IF NOT EXISTS work_checkpoints (
    id TEXT PRIMARY KEY, saved_at TEXT NOT NULL, payload TEXT NOT NULL UNIQUE
  ) STRICT;
  ALTER TABLE work_checkpoints ADD COLUMN format_version INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE work_checkpoints ADD COLUMN payload_hash TEXT;
  PRAGMA user_version = ${databaseVersion};`);
}

function checkpointHash(checkpointId: string, savedAt: string, payload: string)
{
  return createHash("sha256").update(JSON.stringify([checkpointFormatVersion, checkpointId, savedAt, payload])).digest("hex");
}

function parseDatabaseCheckpoint(row: Record<string, unknown>)
{
  try
  {
    const { checkpointId, savedAt } = checkpointReceipt.parse(row);
    const payload = z.string().parse(row.payload);
    if (row.formatVersion === checkpointFormatVersion)
    {
      if (row.payloadHash !== checkpointHash(checkpointId, savedAt, payload)) throw new Error("摘要不匹配。");
    }
    else if (row.formatVersion !== 0 || row.payloadHash !== null)
    {
      throw new Error("记录版本无效。");
    }
    return workCheckpoint.parse({ ...checkpointFields.parse(JSON.parse(payload)), checkpointId, savedAt });
  }
  catch (cause)
  {
    throw new WorkCheckpointError("corrupt", { cause });
  }
}

const checkpointColumns = "id AS checkpointId, saved_at AS savedAt, payload";
const sealedColumns = `${checkpointColumns}, format_version AS formatVersion, payload_hash AS payloadHash`;

export async function saveWorkCheckpoint(input: WorkCheckpointInput, directory = stateDirectory())
{
  const payload = JSON.stringify(workCheckpointInput.parse(input));
  const folder = join(directory, checkpointFolder);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  if (!checkCheckpointFolder(folder)) throw new WorkCheckpointError("unavailable");
  const database = openStateDatabase(join(folder, checkpointDatabase), 3000);
  try
  {
    database.exec("PRAGMA synchronous = FULL; BEGIN IMMEDIATE;");
    initializeDatabase(database);
    const existing = database.prepare(`SELECT ${sealedColumns} FROM work_checkpoints WHERE payload = ?`).get(payload);
    const receipt = existing ? checkpointReceipt.parse(parseDatabaseCheckpoint(existing)) :
      { checkpointId: randomUUID(), savedAt: new Date().toISOString() };
    const hash = checkpointHash(receipt.checkpointId, receipt.savedAt, payload);
    if (!existing)
    {
      database.prepare(`
        INSERT INTO work_checkpoints (id, saved_at, payload, format_version, payload_hash)
        VALUES (?, ?, ?, ?, ?)
      `).run(receipt.checkpointId, receipt.savedAt, payload, checkpointFormatVersion, hash);
    }
    else if (existing.formatVersion === 0)
    {
      database.prepare("UPDATE work_checkpoints SET format_version = ?, payload_hash = ? WHERE id = ?")
        .run(checkpointFormatVersion, hash, receipt.checkpointId);
    }
    database.exec("COMMIT");
    return receipt;
  }
  finally
  {
    database.close();
  }
}

function findDatabaseCheckpoint(path: string, checkpointId: string)
{
  if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
  const database = openReadOnlyStateDatabase(path, 3000);
  try
  {
    database.exec("BEGIN");
    const version = readDatabaseVersion(database);
    if (version === 0 && !database.prepare("SELECT name FROM sqlite_master WHERE name = 'work_checkpoints'").get())
    {
      return undefined;
    }
    const columns = version === 0 ? `${checkpointColumns}, 0 AS formatVersion, NULL AS payloadHash` : sealedColumns;
    const row = database.prepare(`SELECT ${columns} FROM work_checkpoints WHERE id = ?`).get(checkpointId);
    return row && parseDatabaseCheckpoint(row);
  }
  finally
  {
    database.close();
  }
}

async function loadLegacyCheckpoint(path: string, checkpointId: string)
{
  const file = await open(path, safeReadFlags);
  try
  {
    const entry = await file.stat();
    if (!entry.isFile() || entry.nlink !== 1 || (process.geteuid && entry.uid !== process.geteuid()))
    {
      throw new WorkCheckpointError("unavailable");
    }
    const buffer = Buffer.allocUnsafe(128 * 1024);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead >= buffer.length) throw new WorkCheckpointError("corrupt");
    try
    {
      const record = workCheckpoint.parse(JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")));
      if (record.checkpointId !== checkpointId) throw new Error("标识不匹配。");
      return record;
    }
    catch (cause)
    {
      throw new WorkCheckpointError("corrupt", { cause });
    }
  }
  finally
  {
    await file.close();
  }
}

export async function loadWorkCheckpoint(id: string, directory = stateDirectory())
{
  const checkpointId = checkpointReceipt.shape.checkpointId.parse(id);
  const folder = join(directory, checkpointFolder);
  try
  {
    if (!checkCheckpointFolder(folder)) throw new WorkCheckpointError("not_found");
    const record = findDatabaseCheckpoint(join(folder, checkpointDatabase), checkpointId);
    return record ?? await loadLegacyCheckpoint(join(folder, `${checkpointId}.json`), checkpointId);
  }
  catch (cause)
  {
    if (cause instanceof WorkCheckpointError) throw cause;
    const error = cause as NodeJS.ErrnoException & { errcode?: number };
    if (error.code === "ENOENT") throw new WorkCheckpointError("not_found", { cause });
    const sqliteCode = (error.errcode ?? 0) & 0xff;
    if (sqliteCode === 11 || sqliteCode === 26) throw new WorkCheckpointError("corrupt", { cause });
    throw new WorkCheckpointError("unavailable", { cause });
  }
}

async function verifyArtifact(directory: string, artifact: z.infer<typeof artifactManifest>[number])
{
  const path = join(directory, artifact.path);
  try
  {
    if (await realpath(path) !== path) return "unreadable";
    const file = await open(path, safeReadFlags);
    try
    {
      const before = await file.stat({ bigint: true });
      if (!before.isFile()) return "unreadable";
      const hash = createHash("sha256");
      for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
      const after = await lstat(path, { bigint: true });
      if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
      {
        return "changed";
      }
      return hash.digest("hex") === artifact.sha256 ? "verified" : "changed";
    }
    finally
    {
      await file.close();
    }
  }
  catch (error)
  {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
  }
}

export async function verifyWorkCheckpointArtifacts(checkpoint: Pick<WorkCheckpointInput, "artifactIntegrity">, workspace: string)
{
  const directory = await realpath(workspace);
  if (!(await stat(directory)).isDirectory()) throw new Error("请选择有效的工作目录。");
  const artifacts = [];
  for (const artifact of checkpoint.artifactIntegrity ?? [])
  {
    artifacts.push({ path: artifact.path, status: await verifyArtifact(directory, artifact) });
  }
  const status = artifacts.length === 0 ? "unverified" :
    artifacts.every(artifact => artifact.status === "verified") ? "verified" : "inconsistent";
  return { status, artifacts };
}
