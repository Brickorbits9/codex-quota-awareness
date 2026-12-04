import { chmodSync, lstatSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

function protectExistingFile(path: string)
{
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return false;
  if (!file.isFile() || file.nlink !== 1 || (process.geteuid && file.uid !== process.geteuid()))
  {
    throw new Error("状态数据库必须是当前用户独占的普通文件。");
  }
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

export function openStateDatabase(path: string, timeout: number)
{
  const directory = statSync(dirname(path));
  if ((directory.mode & 0o022) || (process.geteuid && directory.uid !== process.geteuid()))
  {
    throw new Error("状态数据库目录须由当前用户所有，且仅允许当前用户写入。");
  }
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
  for (const suffix of ["-journal", "-wal", "-shm"]) protectExistingFile(`${path}${suffix}`);
  return new DatabaseSync(path, { timeout });
}
