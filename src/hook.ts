import { realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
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

function managedTask(directory: string, cwd: string, sessionId: string): Task | undefined
{
  if (!State.exists(directory)) return undefined;
  const id = relative(join(realpathSync(directory), "worktrees"), cwd);
  if (!id || id === ".." || id.includes(sep)) return undefined;
  const state = new State(directory, true);
  try
  {
    const task = state.get(id);
    if (task?.thread === sessionId && task.worktree === cwd &&
        (task.phase === "running" || task.phase === "closing")) return task;
    return undefined;
  }
  finally
  {
    state.close();
  }
}

function additionalContext(hookEventName: "UserPromptSubmit", text: string)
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
  if (input.hook_event_name === "PreToolUse" && active.phase === "closing" &&
      typeof input.turn_id === "string" && input.turn_id === active.attempt?.turnId && typeof command === "string" &&
      /\b(npm|pnpm|yarn|bun)\s+(?:ci|install|add|run\s+build)\b|\b(cargo|gradle)\s+build\b/.test(command))
  {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
      permissionDecisionReason: "额度收尾期间暂停新的依赖安装和构建，请保存当前产物。" } };
  }
  return undefined;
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
  if (input.hook_event_name !== "UserPromptSubmit" && input.hook_event_name !== "PreToolUse") return undefined;
  const cwd = realpathSync(input.cwd);
  const active = managedTask(directory, cwd, input.session_id);
  return active && readQuotaSettings(directory).enabled ? managedOutput(active, input) : undefined;
}
