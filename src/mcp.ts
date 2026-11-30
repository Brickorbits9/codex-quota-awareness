import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { inspectQuota } from "./probe.ts";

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

function quotaError(message: string)
{
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

export function createQuotaMcpServer()
{
  const server = new McpServer({ name: "quota-awareness", version: "0.3.0" },
  {
    instructions: "查询额度时调用 read_codex_quota。报告快照时间、实际返回的额度窗口和重置时间。空值表示数据不可用。额度来自本机已登录 Codex 的 ChatGPT 账号。",
  });
  server.registerTool("read_codex_quota",
  {
    title: "读取当前 Codex 额度",
    description: "实时读取本机已登录 ChatGPT 账号的 Codex 额度窗口、剩余百分比和重置时间。同一账号和工作区适用共享额度时，可用于回答 Work 额度问题。每次调用都查询 Codex App Server。",
    inputSchema: z.object({}).strict(),
    outputSchema: quotaSnapshot,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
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
      const structuredContent = quotaSnapshot.parse({ scope: "codex", ...snapshot });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }],
        structuredContent,
      };
    }
    catch
    {
      return quotaError("暂时无法读取额度，请确认本机 Codex 已登录且网络可用后重试。");
    }
  });
  return server;
}
