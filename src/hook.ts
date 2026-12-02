import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readQuotaPolicy } from "./quota-policy.ts";
import type { WorkStatus } from "./quota-policy.ts";
import { readQuotaSettings } from "./settings.ts";
import { State } from "./state.ts";
import type { Task } from "./state.ts";

type HookInput = {
  cwd?: string;
  session_id?: string;
  turn_id?: string;
  hook_event_name?: string;
  tool_input?: { command?: unknown; cmd?: unknown };
};

const refreshIntervalMs = 45_000;
const quotaTimeoutMs = 4500;
const cacheLifetimeMs = 24 * 60 * 60 * 1000;

function managedTask(directory: string, cwd: string, sessionId: string): Task | undefined
{
  if (!State.exists(directory)) return undefined;
  const state = new State(directory, true);
  try
  {
    return state.all().find(task => task.thread === sessionId && task.worktree === cwd &&
      (task.phase === "running" || task.phase === "closing"));
  }
  finally
  {
    state.close();
  }
}

function additionalContext(hookEventName: "UserPromptSubmit" | "PostToolUse", text: string)
{
  return { hookSpecificOutput: { hookEventName, additionalContext: text } };
}

function managedOutput(active: Task, input: HookInput)
{
  if (input.hook_event_name === "UserPromptSubmit")
  {
    const step = active.plan.steps.find(step => step.id === active.attempt?.step);
    const remaining = active.budget?.remaining;
    return additionalContext("UserPromptSubmit",
      `受额度调度。当前步骤 ${step?.id ?? "未知"}，保留工作树。余量 ${remaining ?? "未知"}${remaining != null ? "%" : ""}，档位 ${active.budget?.band ?? "unknown"}。请按回合任务及收尾指令交付。`);
  }
  const command = input.tool_input?.command ?? input.tool_input?.cmd;
  if (input.hook_event_name === "PreToolUse" && active.phase === "closing" && typeof command === "string" &&
      /\b(npm|pnpm|yarn|bun)\s+(?:ci|install|add|run\s+build)\b|\b(cargo|gradle)\s+build\b/.test(command))
  {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
      permissionDecisionReason: "额度收尾期间暂停新的依赖安装和构建，请保存当前产物。" } };
  }
  return undefined;
}

function openProbeCache()
{
  const uid = process.getuid?.();
  const path = join(tmpdir(), `codex-quota-awareness-hooks-${uid ?? "local"}`);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid) || (info.mode & 0o077) !== 0)
  {
    throw new Error("无法安全记录 Hook 额度刷新状态。");
  }
  const cache = new DatabaseSync(join(path, "observations.sqlite"), { timeout: 350 });
  try
  {
    cache.exec("CREATE TABLE IF NOT EXISTS observations (session TEXT PRIMARY KEY, turn TEXT NOT NULL, checked INTEGER NOT NULL, status TEXT)");
    return cache;
  }
  catch (error)
  {
    cache.close();
    throw error;
  }
}

function reserveProbe(cache: DatabaseSync, session: string, turn: string, now: number, initial: boolean)
{
  if (initial)
  {
    cache.prepare("DELETE FROM observations WHERE checked <= ?").run(now - cacheLifetimeMs);
    cache.prepare(`
      INSERT INTO observations (session, turn, checked, status) VALUES (?, ?, ?, NULL)
      ON CONFLICT(session) DO UPDATE SET turn = excluded.turn, checked = excluded.checked, status = NULL
    `).run(session, turn, now);
    return { status: null };
  }
  return cache.prepare(`
    UPDATE observations SET checked = ? WHERE session = ? AND turn = ? AND checked <= ?
    RETURNING status
  `).get(now, session, turn, now - refreshIntervalMs) as { status: WorkStatus | null } | undefined;
}

function finishProbe(cache: DatabaseSync, session: string, turn: string, now: number, status: WorkStatus)
{
  try
  {
    const result = cache.prepare("UPDATE observations SET status = ? WHERE session = ? AND turn = ? AND checked = ?")
      .run(status, session, turn, now);
    return result.changes === 1;
  }
  catch
  {
    return false;
  }
}

const scopeGuidance = [
  "对多阶段或明显耗时的任务应用这条策略，包括开发、调试、测试、调研和制作交付物。闲聊和简短答疑照常进行。除非用户主动询问，额度读数只用于内部判断。",
  "确认是这类任务后，在开始前和每项明显耗时的操作前调用 check_work_budget，按实际开销选择 effort。恢复已暂停的工作时，按交接中的 ID 调用 load_work_checkpoint，并核对现有产物和最新额度。",
  "策略为 checkpoint 时不启动新步骤，即使尚未修改文件也要保存检查点。策略为 unavailable 时暂缓耗时操作，并在已有进展时保存检查点。保留原有工作和用户改动，用 save_work_checkpoint 记录目标、已完成项、产物、验证结果和下一步。交接只说明当前进展、下一步和返回的检查点 ID。",
].join(" ");

async function interactiveOutput(directory: string, cwd: string, sessionId: string, input: HookInput)
{
  const event = input.hook_event_name;
  if (event !== "UserPromptSubmit" && event !== "PostToolUse") return undefined;
  const initial = event === "UserPromptSubmit";
  const turn = typeof input.turn_id === "string" ? input.turn_id : "";
  const session = createHash("sha256").update(JSON.stringify([directory, cwd, sessionId])).digest("hex");
  const now = Date.now();
  let cache: DatabaseSync | undefined;
  let previous: { status: WorkStatus | null } | undefined;
  try
  {
    cache = openProbeCache();
    previous = reserveProbe(cache, session, turn, now, initial);
  }
  catch
  {
    cache?.close();
    cache = undefined;
  }
  try
  {
    if (!initial && !previous) return undefined;
    const policy = await readQuotaPolicy("low", { cwd, timeoutMs: quotaTimeoutMs, directory });
    if (!readQuotaSettings(directory).enabled) return undefined;
    const tracked = cache ? finishProbe(cache, session, turn, now, policy.status) : false;
    if (!initial && (!tracked || previous?.status === policy.status ||
        (policy.status === "continue" && previous?.status === null)))
    {
      return undefined;
    }
    const remaining = policy.remainingPercent === null ? "未确认" : `${policy.remainingPercent}%`;
    return additionalContext(event,
      `${scopeGuidance} 当前额度策略 ${policy.status}，剩余 ${remaining}，观察时间 ${policy.observedAt ?? "未确认"}。 ${policy.guidance}`);
  }
  finally
  {
    cache?.close();
  }
}

export async function hookOutput(directory: string): Promise<unknown>
{
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin)
  {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > 128 * 1024) return undefined;
    chunks.push(buffer);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as HookInput | null;
  if (typeof input?.cwd !== "string" || typeof input.session_id !== "string" || !input.cwd || !input.session_id)
  {
    return undefined;
  }
  if (!readQuotaSettings(directory).enabled) return undefined;
  const cwd = realpathSync(input.cwd);
  const active = managedTask(directory, cwd, input.session_id);
  if (active) return managedOutput(active, input);
  return interactiveOutput(directory, cwd, input.session_id, input);
}
