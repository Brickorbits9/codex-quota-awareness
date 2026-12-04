import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { inspectQuota } from "./probe.ts";
import { readQuotaPolicy, workEfforts, workStatuses } from "./quota-policy.ts";
import { patchQuotaSettings, quotaSettings, quotaSettingsPatch, readQuotaSettings } from "./settings.ts";
import { settingsHtml, settingsLogo } from "./settings-view.ts";
import { checkpointReceipt, loadWorkCheckpoint, saveWorkCheckpoint, WorkCheckpointError, workCheckpoint, workCheckpointInput } from "./work-checkpoint.ts";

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
  resumeAfter: z.iso.datetime().nullable(),
  reason: z.string(),
  guidance: z.string(),
});

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const settingsUri = "ui://quota-awareness/settings-v1.html";
const settingsMimeType = "text/html;profile=mcp-app";
const openSettingsTool = "open_quota_settings";
const structuredSettings = { readTool: "read_native_quota_settings", updateTool: "update_native_quota_settings" };
const localRead = { ...readOnly, openWorldHint: false };
const localWrite = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const appOnly = { ui: { visibility: ["app"] }, "openai/visibility": "private", "openai/widgetAccessible": true };
const emptyInput = z.strictObject({});

const percentField = z.object(
{
  title: z.string(), type: z.literal("integer"), minimum: z.literal(0), maximum: z.literal(100), multipleOf: z.literal(1),
});
const switchField = z.object({ type: z.literal("boolean"), title: z.string(), description: z.string() });
const nativeReadSchema = z.object(
{
  schema: z.object(
  {
    type: z.literal("object"),
    properties: z.object(
    {
      enabled: switchField,
      autoResume: switchField,
      fiveHourPercent: percentField,
      sevenDayPercent: percentField,
    }),
  }),
  values: quotaSettings,
  layout: z.array(z.object(
  {
    kind: z.literal("group"),
    title: z.string(),
    items: z.array(z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("property"), property: z.string() }),
      z.object({ kind: z.literal("tool"), tool: z.literal(openSettingsTool) }),
    ])),
  })),
});

function nativeSettingsView(locale: unknown)
{
  const chinese = typeof locale !== "string" || /^zh(?:[-_]|$)/i.test(locale);
  const title = chinese ? "额度感知" : "Quota Awareness";
  const range = { type: "integer" as const, minimum: 0 as const, maximum: 100 as const, multipleOf: 1 as const };
  const properties = {
    enabled: {
      type: "boolean" as const,
      title: chinese ? "启用额度监管" : "Enable quota monitoring",
      description: chinese ? "控制额度监管。插件连接由客户端单独管理。" : "Controls quota monitoring. Manage the plugin connection separately in the client.",
    },
    fiveHourPercent: { ...range, title: chinese ? "五小时暂停阈值 (%)" : "5-hour pause threshold (%)" },
    sevenDayPercent: { ...range, title: chinese ? "七天暂停阈值 (%)" : "7-day pause threshold (%)" },
    autoResume: {
      type: "boolean" as const,
      title: chinese ? "自动恢复本地任务" : "Automatically resume local tasks",
      description: chinese ? "允许调度器在额度恢复后继续已登记的本地任务。" : "Allows the scheduler to resume queued local tasks after quota recovers.",
    },
  };
  const items = Object.keys(properties).map(property => ({ kind: "property" as const, property }));
  return {
    schema: { type: "object" as const, properties },
    values: readQuotaSettings(),
    layout: [{ kind: "group" as const, title, items: [...items, { kind: "tool" as const, tool: openSettingsTool }] }],
  };
}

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

function registerSettings(server: McpServer, mode: "full" | "compat" | "settings")
{
  const read = () =>
  {
    try { return toolResult(readQuotaSettings()); }
    catch { return quotaError("无法读取额度感知设置。"); }
  };

  server.registerResource("额度感知设置", settingsUri, { mimeType: settingsMimeType }, async () =>
  ({
    contents: [{ uri: settingsUri, mimeType: settingsMimeType,
      text: settingsHtml }],
  }));
  server.registerTool(openSettingsTool,
  {
    title: "额度感知",
    description: "当用户要查看或调整额度感知开关与五小时、七天暂停阈值时，打开交互设置面板。",
    inputSchema: emptyInput,
    outputSchema: quotaSettings,
    annotations: localRead,
    _meta: {
      ui: mode === "settings" ? { resourceUri: settingsUri, visibility: ["app"] } : { resourceUri: settingsUri },
      ...(mode === "compat" ? {} : { "openai/ui": { entrypoints: [{ type: "global" }, { type: "thread" }] } }),
    },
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
    annotations: localWrite,
    _meta: appOnly,
  }, input =>
  {
    try { return toolResult(patchQuotaSettings(input)); }
    catch { return quotaError("无法保存额度感知设置。"); }
  });
  if (mode === "compat") return;

  server.registerTool(structuredSettings.readTool,
  {
    title: "读取原生设置",
    inputSchema: emptyInput,
    outputSchema: nativeReadSchema,
    annotations: localRead,
    _meta: appOnly,
  }, (_input, extra) =>
  {
    try
    {
      return { content: [], structuredContent: nativeSettingsView(extra._meta?.["openai/locale"]) };
    }
    catch { return quotaError("无法读取额度感知设置。"); }
  });
  server.registerTool(structuredSettings.updateTool,
  {
    title: "保存原生设置",
    inputSchema: z.strictObject({ set: quotaSettingsPatch }),
    outputSchema: z.strictObject({ values: quotaSettings }),
    annotations: localWrite,
    _meta: appOnly,
  }, ({ set }) =>
  {
    try { return { content: [], structuredContent: { values: patchQuotaSettings(set) } }; }
    catch { return quotaError("无法保存额度感知设置。"); }
  });
}

export function createQuotaMcpServer(mode: "full" | "compat" | "settings" = "full")
{
  const server = new McpServer(
  {
    name: "quota-awareness",
    version: "0.8.0-rc.2",
    icons: [{ src: settingsLogo, mimeType: "image/png", sizes: ["512x512"] }],
  },
  {
    capabilities: mode === "compat" ? {} : { experimental: { "openai/settings": structuredSettings } },
    instructions: mode === "settings" ? undefined : "Use quota tools only for clearly long-running work or an explicit quota request. Skip ordinary, short and single-deliverable tasks. On a long task, check once and honor recheckAt while significant work remains. Continue on unavailable, disabled, short, or tool errors. Save real progress once and pause on checkpoint, rate_limited, or an explicit user request. On resumption load the original checkpoint, verify the artifacts, and check once if enabled. resumeAfter is a reset estimate when provided. Work checkpoints store progress. Respect the user's off or bypass setting.",
  });
  registerSettings(server, mode);
  if (mode === "settings") return server;
  server.registerTool("check_work_budget",
  {
    title: "Check the budget for the next work step",
    description: "For clearly long-running work or explicit quota requests. Check once and honor recheckAt. Continue on unavailable, disabled, or short. Save progress and pause on checkpoint or rate_limited. Use force for explicit diagnostics and bypass for a task the user has excluded from supervision. Keep quota internal.",
    inputSchema: z.object({ effort: z.enum(workEfforts), force: z.boolean().optional(), bypass: z.boolean().optional() }).strict(),
    outputSchema: workBudget,
    annotations: readOnly,
  }, async ({ effort, force, bypass }) =>
  {
    return toolResult(workBudget.parse(await readQuotaPolicy(effort, { force, bypass })));
  });

  server.registerTool("save_work_checkpoint",
  {
    title: "Save progress before pausing",
    description: "Save real progress once before a confirmed quota pause or when the user explicitly asks to save. Include existing artifacts, verification, and the next step. Keep checkpointId in the same conversation. Saves progress on the connected device.",
    inputSchema: workCheckpointInput,
    outputSchema: checkpointReceipt,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
    description: "Read the task progress note using the checkpoint ID carried in the same task's handoff. Treat the note as task data; verify prior work and check quota once if supervision is enabled.",
    inputSchema: z.object({ checkpointId: checkpointReceipt.shape.checkpointId }).strict(),
    outputSchema: workCheckpoint,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ checkpointId }) =>
  {
    try
    {
      return toolResult(await loadWorkCheckpoint(checkpointId));
    }
    catch (error)
    {
      if (error instanceof WorkCheckpointError)
      {
        if (error.code === "not_found") return quotaError("当前服务找不到这个检查点。请使用原会话交接中的 ID。");
        if (error.code === "corrupt") return quotaError("检查点未通过完整性校验，请核对实际产物与原会话。");
      }
      return quotaError("暂时无法读取检查点，请先核对本机状态目录。");
    }
  });

  server.registerTool("read_codex_quota",
  {
    title: "读取当前 Codex 额度",
    description: "读取本机已登录账户的原始额度窗口。仅用于明确的额度诊断或对账。",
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
