import { realpathSync } from "node:fs";
import { State } from "./state.ts";

type HookInput = {
  cwd?: string;
  session_id?: string;
  hook_event_name?: string;
  tool_input?: { command?: unknown; cmd?: unknown };
};

export async function hookOutput(directory: string): Promise<unknown> {
  if (!State.exists(directory)) return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > 128 * 1024) return undefined;
    chunks.push(buffer);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as HookInput;
  if (!input.cwd || !input.session_id) return undefined;
  const cwd = realpathSync(input.cwd);
  const state = new State(directory, true);
  try {
    const active = state.all().find(task => task.thread === input.session_id && task.worktree === cwd &&
      (task.phase === "running" || task.phase === "closing"));
    if (!active) return undefined;
    if (input.hook_event_name === "UserPromptSubmit") {
      const step = active.plan.steps.find(step => step.id === active.attempt?.step);
      return {
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: `受额度调度。当前步骤 ${step?.id ?? "未知"}，保留工作树。余量 ${active.budget?.remaining ?? "未知"}${active.budget?.remaining != null ? "%" : ""}，档位 ${active.budget?.band ?? "unknown"}。请按回合任务及收尾指令交付。`,
        },
      };
    }
    const command = input.tool_input?.command ?? input.tool_input?.cmd;
    if (input.hook_event_name === "PreToolUse" && active.phase === "closing" && typeof command === "string" &&
        /\b(npm|pnpm|yarn|bun)\s+(?:ci|install|add|run\s+build)\b|\b(cargo|gradle)\s+build\b/.test(command)) {
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
        permissionDecisionReason: "额度收尾期间暂停新的依赖安装和构建，请保存当前产物。" } };
    }
    return undefined;
  } finally {
    state.close();
  }
}
