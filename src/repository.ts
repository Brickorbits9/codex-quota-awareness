import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";

function git(cwd: string, args: string[], env = process.env): string {
  return execFileSync("git", args, {
    cwd, env, encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function repository(cwd: string) {
  try {
    const path = realpathSync(git(cwd, ["rev-parse", "--show-toplevel"]).trim());
    const base = git(path, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
    const common = realpathSync(git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim());
    return { path, base, common };
  } catch {
    throw new Error("请选择至少有一次提交的 Git 项目。");
  }
}

export function initWorktree(repo: string, cwd: string, base: string) {
  git(repo, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", cwd, base]);
}

export function snapshot(cwd: string, base: string, ref?: string) {
  const head = git(cwd, ["rev-parse", "HEAD"]).trim();
  const index = git(cwd, ["write-tree"]).trim();
  const directory = mkdtempSync(join(tmpdir(), "quota-index-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(directory, "index") };
    git(cwd, ["read-tree", base], env);
    git(cwd, ["add", "-A", "--", "."], env);
    const tree = git(cwd, ["write-tree"], env).trim();
    const files = git(cwd, ["diff-tree", "--no-commit-id", "-r", "--name-only", "-z", base, tree], env)
      .split("\0").filter(Boolean);
    if (ref) persistCheckpointRef(cwd, ref, tree);
    return { tree, head, index, files };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export type TreeSnapshot = ReturnType<typeof snapshot>;

export function checkpointRefMatches(cwd: string, ref: string, tree: string): boolean
{
  try
  {
    return git(cwd, ["show-ref", "--verify", "--hash", "--", ref]).trim() === tree;
  }
  catch
  {
    return false;
  }
}

export function persistCheckpointRef(cwd: string, ref: string, tree: string): void
{
  try
  {
    git(cwd, ["update-ref", ref, tree, ""]);
  }
  catch (error)
  {
    if (!checkpointRefMatches(cwd, ref, tree)) throw error;
  }
}

export async function artifactDigest(cwd: string, path: string) {
  const file = join(cwd, path);
  try {
    if (!lstatSync(file).isFile() || relative(realpathSync(cwd), realpathSync(file)) !== path) return null;
    // An ignored artifact would be absent from the Git checkpoint.
    const check = spawn("git", ["check-ignore", "--quiet", "--", path], { cwd, stdio: "ignore" });
    const ignored = await new Promise<boolean>(resolve => {
      check.once("error", () => resolve(true));
      check.once("close", code => resolve(code !== 1));
    });
    if (ignored) return null;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return { path, sha256: hash.digest("hex") };
  } catch {
    return null;
  }
}

export type Verification = { argv: string[]; exitCode: number | null; signal: string | null; timedOut: boolean; output: string };

export function verify(cwd: string, argv: string[], signal: AbortSignal): Promise<Verification> {
  return new Promise(resolve => {
    const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "";
    let timedOut = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const killGroup = (kind: NodeJS.Signals) => {
      if (!child.pid) return;
      try { process.kill(-child.pid, kind); } catch { /* process group already exited */ }
    };
    const stop = () => {
      killGroup("SIGTERM");
      escalation ??= setTimeout(() => killGroup("SIGKILL"), 1000);
      escalation.unref();
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, 120_000);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", chunk => { output = (output + chunk).slice(-4000); });
    }
    child.on("error", error => { output = error.message; });
    child.once("close", (exitCode, exitSignal) => {
      clearTimeout(timer);
      if (escalation) clearTimeout(escalation);
      if (signal.aborted || timedOut) killGroup("SIGKILL");
      signal.removeEventListener("abort", stop);
      resolve({ argv, exitCode, signal: exitSignal, timedOut, output });
    });
  });
}
