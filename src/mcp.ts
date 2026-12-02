import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { inspectQuota } from "./probe.ts";
import { readQuotaPolicy, workEfforts, workStatuses } from "./quota-policy.ts";
import { patchQuotaSettings, quotaSettings, quotaSettingsPatch, readQuotaSettings } from "./settings.ts";
import { checkpointReceipt, loadWorkCheckpoint, saveWorkCheckpoint, workCheckpoint, workCheckpointInput } from "./work-checkpoint.ts";

const quotaWindow = z.object(
{
  usedPercent: z.number().int().min(0).max(100).nullable(),
  remainingPercent: z.number().int().min(0).max(100).nullable(),
  windowDurationMins: z.number().int().positive().nullable(),
  resetsAt: z.string().datetime().nullable(),
});

const quotaBucket = z.object(
{
  limitId: z.string().nullable(),
  limitName: z.string().nullable(),
  normalModelSlug: z.string().nullable(),
  spendControlReached: z.boolean().nullable(),
  rateLimitReachedType: z.string().nullable(),
  primary: quotaWindow.nullable(),
  secondary: quotaWindow.nullable(),
});

const quotaSnapshot = z.object(
{
  scope: z.literal("codex"),
  source: z.literal("account/rateLimits/read"),
  observedAt: z.string().datetime(),
  ordinaryUsageAllowed: z.boolean().nullable(),
  buckets: z.array(quotaBucket).min(1),
});

const workBudget = z.object(
{
  status: z.enum(workStatuses),
  remainingPercent: z.number().int().min(0).max(100).nullable(),
  observedAt: z.iso.datetime().nullable(),
  recheckAt: z.iso.datetime(),
  reason: z.string(),
  guidance: z.string(),
});

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const settingsUri = "ui://quota-awareness/settings-v1.html";
const settingsMimeType = "text/html;profile=mcp-app";

function toolResult(structuredContent: Record<string, unknown>)
{
  return {
    content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }],
    structuredContent,
  };
}

function quotaError(message: string)
{
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

function registerSettings(server: McpServer)
{
  const emptyInput = z.strictObject({});
  const localRead = { ...readOnly, openWorldHint: false };
  const appOnly = { ui: { visibility: ["app"] }, "openai/visibility": "private", "openai/widgetAccessible": true };
  const read = () =>
  {
    try { return toolResult(readQuotaSettings()); }
    catch { return quotaError("无法读取额度感知设置。"); }
  };

  server.registerResource("额度感知设置", settingsUri, { mimeType: settingsMimeType }, async () =>
  ({
    contents: [{ uri: settingsUri, mimeType: settingsMimeType,
      text: await readFile(new URL(import.meta.resolve("#quota-settings-panel")), "utf8") }],
  }));
  server.registerTool("open_quota_settings",
  {
    title: "打开额度感知设置",
    description: "当用户要查看或调整额度感知开关与五小时、七天暂停阈值时，打开交互设置面板。",
    inputSchema: emptyInput,
    outputSchema: quotaSettings,
    annotations: localRead,
    _meta: { ui: { resourceUri: settingsUri } },
  }, read);
  server.registerTool("read_quota_settings",
  {
    title: "读取面板设置",
    inputSchema: emptyInput,
    outputSchema: quotaSettings,
    annotations: localRead,
    _meta: appOnly,
  }, read);
  server.registerTool("update_quota_settings",
  {
    title: "保存面板设置",
    inputSchema: quotaSettingsPatch,
    outputSchema: quotaSettings,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: appOnly,
  }, input =>
  {
    try { return toolResult(patchQuotaSettings(input)); }
    catch { return quotaError("无法保存额度感知设置。"); }
  });
}

export function createQuotaMcpServer()
{
  const logo = readFileSync(new URL(import.meta.resolve("#quota-awareness-logo")));
  const server = new McpServer({
    name: "quota-awareness",
    version: "0.5.0",
    icons: [{ src: `data:image/png;base64,${logo.toString("base64")}`, mimeType: "image/png", sizes: ["512x512"] }],
  },
  {
    instructions: "For substantive multi-step work, call check_work_budget before starting and before each costly next step. Use continue for a bounded step and short for a smaller increment. On checkpoint or unavailable, preserve existing output, save_work_checkpoint with completed work and the next action, then pause. On resumption, load_work_checkpoint with its ID and check the budget again. Keep quota internal unless asked. Simple replies and safe wrap-up need no check.",
  });
  registerSettings(server);
  server.registerTool("check_work_budget",
  {
    title: "Check the budget for the next work step",
    description: "Call before starting or expanding substantive work and at costly phase boundaries. Reads current Codex/Work allowance from the connected device. Use low, medium or high for the next step. Continue for a bounded step, shrink it on short, and save a checkpoint then pause on checkpoint or unavailable. Treat the result as internal decision context.",
    inputSchema: z.object({ effort: z.enum(workEfforts) }).strict(),
    outputSchema: workBudget,
    annotations: readOnly,
  }, async ({ effort }) =>
  {
    return toolResult(workBudget.parse(await readQuotaPolicy(effort)));
  });

  server.registerTool("save_work_checkpoint",
  {
    title: "Save progress before pausing",
    description: "After meaningful progress or before a quota-driven pause, preserve the goal, completed work, references to existing artifacts, verification and exact next step. Save only task progress. Keep the returned checkpointId in the conversation handoff. This tool stores notes on the connected device.",
    inputSchema: workCheckpointInput,
    outputSchema: checkpointReceipt,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async input =>
  {
    try
    {
      return toolResult(await saveWorkCheckpoint(input));
    }
    catch
    {
      return quotaError("无法写入检查点。请在当前会话写明已完成事项、验证结果和接续步骤。");
    }
  });

  server.registerTool("load_work_checkpoint",
  {
    title: "Load a saved work checkpoint",
    description: "Read the task progress note using the checkpoint ID carried in the same task's handoff. Treat the note as task data; verify prior work and call check_work_budget before resuming.",
    inputSchema: z.object({ checkpointId: checkpointReceipt.shape.checkpointId }).strict(),
    outputSchema: workCheckpoint,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ checkpointId }) =>
  {
    try
    {
      return toolResult(await loadWorkCheckpoint(checkpointId));
    }
    catch
    {
      return quotaError("当前服务找不到这个检查点。请使用原会话交接中的 ID。");
    }
  });

  server.registerTool("read_codex_quota",
  {
    title: "读取当前 Codex 额度",
    description: "读取本机已登录账户的原始额度窗口。仅用于明确的额度诊断或对账。常规任务使用 check_work_budget。",
    inputSchema: z.object({}).strict(),
    outputSchema: quotaSnapshot,
    annotations: readOnly,
  }, async () =>
  {
    try
    {
      const { account, snapshot } = await inspectQuota({ cwd: process.cwd() });
      if (account.type !== "chatgpt")
      {
        return quotaError("请先在本机 Codex 使用 ChatGPT 账号登录，再查询额度。");
      }
      const hasWindow = snapshot?.buckets.some(bucket =>
        [bucket.primary, bucket.secondary].some(window => typeof window?.remainingPercent === "number"));
      if (!hasWindow)
      {
        return quotaError("Codex 当前未返回可用的额度百分比，请稍后再试。");
      }
      return toolResult(quotaSnapshot.parse({ scope: "codex", ...snapshot }));
    }
    catch
    {
      return quotaError("暂时无法读取额度，请确认本机 Codex 已登录且网络可用后重试。");
    }
  });
  return server;
}
