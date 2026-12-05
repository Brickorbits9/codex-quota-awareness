import { chmodSync, lstatSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

function stateDatabaseFile(path: string)
{
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return undefined;
  if (!file.isFile() || file.nlink !== 1 || (process.geteuid && file.uid !== process.geteuid()))
  {
    throw new Error("状态数据库必须是当前用户独占的普通文件。");
  }
  return file;
}

function protectExistingFile(path: string)
{
  const file = stateDatabaseFile(path);
  if (!file) return false;
  try
  {
    if ((file.mode & 0o777) !== 0o600) chmodSync(path, 0o600);
    return true;
  }
  catch (error)
  {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function checkStateDatabaseDirectory(path: string)
{
  const directory = statSync(dirname(path));
  if (!directory.isDirectory() || (directory.mode & 0o022) ||
    (process.geteuid && directory.uid !== process.geteuid()))
  {
    throw new Error("状态数据库目录须由当前用户所有，且仅允许当前用户写入。");
  }
}

const sidecars = ["-journal", "-wal", "-shm"];

export function openReadOnlyStateDatabase(path: string, timeout: number)
{
  checkStateDatabaseDirectory(path);
  if (!stateDatabaseFile(path)) throw new Error("状态数据库不存在。");
  for (const suffix of sidecars) stateDatabaseFile(`${path}${suffix}`);
  return new DatabaseSync(path, { readOnly: true, timeout });
}

export function openStateDatabase(path: string, timeout: number)
{
  checkStateDatabaseDirectory(path);
  if (!protectExistingFile(path))
  {
    try
    {
      writeFileSync(path, "", { flag: "wx", mode: 0o600 });
    }
    catch (error)
    {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !protectExistingFile(path)) throw error;
    }
  }
  for (const suffix of sidecars) protectExistingFile(`${path}${suffix}`);
  return new DatabaseSync(path, { timeout });
}
