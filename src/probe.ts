import { setTimeout as delay } from "node:timers/promises";
import type { Turn } from "../.generated/v2/Turn.ts";
import { AppServer, AppServerError } from "./app-server.ts";
import type { AppServerOptions } from "./app-server.ts";
import { summarizeBucket, summarizeRateLimits } from "./quota.ts";

const marker = "QUOTA_PROBE_OK";
const readOnly = { sandbox: "read-only", approvalPolicy: "never" } as const;

async function readAccount(server: AppServer) {
  const { account } = await server.request("account/read", { refreshToken: false });
  return { type: account?.type ?? null, planType: account?.type === "chatgpt" ? account.planType : null };
}

async function readLimits(server: AppServer) {
  return summarizeRateLimits(await server.request("account/rateLimits/read", { excludeResetCreditDetails: true }));
}

async function tryReadLimits(server: AppServer) {
  try {
    return await readLimits(server);
  } catch (error) {
    return { error: error instanceof Error ? error.message : "额度读取失败。" };
  }
}

function recordQuotaUpdates(server: AppServer) {
  const latest = new Map<string | null, { observedAt: string; bucket: ReturnType<typeof summarizeBucket> }>();
  let count = 0;
  const stop = server.subscribe(event => {
    if (event.method !== "account/rateLimits/updated") return;
    const raw = event.params.rateLimits;
    const bucket = summarizeBucket(raw.limitId ?? null, raw);
    count++;
    latest.set(bucket.limitId, { observedAt: new Date().toISOString(), bucket });
  });
  return {
    stop,
    summary: () => ({ source: "account/rateLimits/updated", count, latestByBucket: [...latest.values()] }),
  };
}

export class ConfirmedQuotaLimitError extends Error
{
}

export async function inspectQuota(options: AppServerOptions, watchSeconds = 0) {
  const server = await AppServer.connect(options);
  const updates = recordQuotaUpdates(server);
  try {
    const account = await readAccount(server);
    const initial = await readLimits(server).catch(error =>
    {
      if (account.type === "chatgpt" && error instanceof AppServerError && error.rateLimited)
      {
        throw new ConfirmedQuotaLimitError("服务端报告额度限制。", { cause: error });
      }
      throw error;
    });
    if (!watchSeconds) return { account, snapshot: initial };
    const watchMs = watchSeconds * 1000;
    await server.waitFor(delay(watchMs, undefined, { ref: false }), watchMs + 1000,
      () => new Error("等待额度通知超时。"));
    const followUp = await tryReadLimits(server);
    return { account, initial, followUp, notifications: updates.summary() };
  } finally {
    updates.stop();
    await server.close();
  }
}

function checkProbeLimits(snapshot: Awaited<ReturnType<typeof readLimits>>, model?: string): void {
  const metered = snapshot.buckets.filter(bucket => bucket.limitId === "codex" || (model && bucket.normalModelSlug === model));
  const relevant = metered.length ? metered : snapshot.buckets;
  const remaining = relevant.flatMap(bucket => [bucket.primary?.remainingPercent, bucket.secondary?.remainingPercent])
    .filter(percent => typeof percent === "number");
  const blocked = relevant.some(bucket =>
    bucket.spendControlReached === true || bucket.rateLimitReachedType);
  if (snapshot.ordinaryUsageAllowed !== true || blocked || remaining.length === 0) {
    throw new Error("额度快照显示当前无法探查，或缺少有效窗口数据。试验回合未启动。");
  }
  if (remaining.some(percent => percent <= 8)) {
    throw new Error("相关额度窗口余量不超过 8%，保留剩余额度。试验回合未启动。");
  }
}

async function runOneTurn(server: AppServer, threadId: string): Promise<Turn> {
  let turnId: string | undefined;
  const earlyCompletions = new Map<string, Turn>();
  let deliver: (turn: Turn) => void = () => {};
  const completion = new Promise<Turn>(resolve => { deliver = resolve; });
  const stop = server.subscribe(event => {
    if (event.method !== "turn/completed" || event.params.threadId !== threadId) return;
    const { turn } = event.params;
    if (!turnId) earlyCompletions.set(turn.id, turn);
    else if (turn.id === turnId) deliver(turn);
  });
  try {
    const { turn } = await server.request("turn/start", {
      threadId,
      input: [{ type: "text", text: `This is a protocol probe. Reply with exactly ${marker}. Do not use tools or read any files.`, text_elements: [] }],
    });
    turnId = turn.id;
    return earlyCompletions.get(turnId) ?? await server.waitFor(
      completion, 90_000, () => new Error("未在 90 秒内收到当前回合的完成通知。"),
    );
  } catch (error) {
    if (turnId) {
      await server.request("turn/interrupt", { threadId, turnId }).catch(() => undefined);
    }
    throw error;
  } finally {
    stop();
  }
}

async function runInitialProbe(options: AppServerOptions, requestedModel?: string) {
  const server = await AppServer.connect(options);
  const updates = recordQuotaUpdates(server);
  try {
    const account = await readAccount(server);
    if (account.type !== "chatgpt") throw new Error("线程探查需要 Codex 的 ChatGPT 登录。");
    const before = await readLimits(server);
    checkProbeLimits(before, requestedModel);
    const { thread, model } = await server.request("thread/start", {
      ...readOnly, cwd: options.cwd, ephemeral: false, model: requestedModel,
    });
    checkProbeLimits(await readLimits(server), model);
    const turn = await runOneTurn(server, thread.id);
    if (turn.status !== "completed") {
      const reason = turn.error?.codexErrorInfo;
      throw new Error(reason === "usageLimitExceeded" ? "探查回合遇到账户额度限制。" : `探查回合结束状态为 ${turn.status}。`);
    }
    const after = await tryReadLimits(server);
    return { account, model, threadId: thread.id, turnId: turn.id, before, after, notifications: updates.summary() };
  } finally {
    updates.stop();
    await server.close();
  }
}

export async function probeRestart(options: AppServerOptions, requestedModel?: string) {
  const started = await runInitialProbe(options, requestedModel);
  const restarted = await AppServer.connect(options);
  try {
    const { thread } = await restarted.request("thread/resume", {
      ...readOnly, threadId: started.threadId, excludeTurns: true,
    });
    if (thread.id !== started.threadId) throw new Error("恢复后的线程 ID 与原线程不一致。");
    const { data } = await restarted.request("thread/turns/list", {
      threadId: thread.id, limit: 1, sortDirection: "desc", itemsView: "full",
    });
    const last = data[0];
    if (last?.id !== started.turnId || last.status !== "completed") {
      throw new Error("重启后无法确认原回合已完成。");
    }
    const hasMarker = last.items.some(item => item.type === "agentMessage" && item.text.trim() === marker);
    if (!hasMarker) throw new Error("原回合已恢复，但未从持久化历史读到预期的探查结果。");
    return { ...started, resumedSameThread: true, verifiedPersistedReply: true };
  } finally {
    await restarted.close();
  }
}
