import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Turn } from "../.generated/v2/Turn.ts";
import type { RateLimitSnapshot } from "../.generated/v2/RateLimitSnapshot.ts";
import type { ThreadStartResponse } from "../.generated/v2/ThreadStartResponse.ts";
import { AppServer, AppServerError } from "./app-server.ts";
import type { AppServerOptions } from "./app-server.ts";
import { budgetFor, chooseStep, recheckMs } from "./budget.ts";
import type { Budget, Snapshot } from "./budget.ts";
import { hasExplicitQuotaRefusal, summarizeBucket, summarizeRateLimits } from "./quota.ts";
import { artifactDigest, checkpointRefMatches, initWorktree, persistCheckpointRef, repository, snapshot, verify } from "./repository.ts";
import type { TreeSnapshot, Verification } from "./repository.ts";
import { defaultQuotaSettings, readQuotaSettings } from "./settings.ts";
import type { QuotaSettings } from "./settings.ts";
import type { Checkpoint, Closure, Phase, State, Task } from "./state.ts";
import { canRunAt, nextAllowedAt } from "./task-plan.ts";
import type { Step } from "./task-plan.ts";

export type WorkerOptions = {
  command?: AppServerOptions["command"];
  now?: () => number;
  signal?: AbortSignal;
  pollMs?: number;
  graceMs?: number;
};
const stopped = new Set<Phase>(["complete", "cancelled", "paused", "needs_review"]);
const activePollMs = 60_000;
const activeFailureCooldownMs = 180_000;
const heartbeatMs = 150;
const uncheckedSettings = { ...defaultQuotaSettings, enabled: false };
const localPolicy = {
  sandbox: "workspace-write",
  approvalPolicy: "never",
  config: { "sandbox_workspace_write.network_access": false, "features.apps": false, "web_search": "disabled" },
} as const;
const textInput = (text: string) => [{ type: "text" as const, text, text_elements: [] }];
const message = (e: unknown) => e instanceof Error ? e.message : "运行失败";
const attemptMarker = (id: string) => `[quota-attempt:${id}]`;

function quotaCheckpointMarker(attemptId: string)
{
  return `[quota-checkpoint:${attemptId}]`;
}

function requestedQuotaCheckpoint(turn: Turn, attemptId: string)
{
  const final = turn.items.findLast(item => item.type === "agentMessage");
  return final?.type === "agentMessage" && (final.phase === "final_answer" || final.phase == null) &&
    final.text.trimEnd().split("\n").at(-1) === quotaCheckpointMarker(attemptId);
}

function serviceStop(now: number): Budget
{
  return { band: "stop", remaining: null, stopReason: "service", nextCheck: now + recheckMs,
    reason: "服务端报告额度限制" };
}
const hash = (value?: string | null) => typeof value === "string" && value.trim() ? createHash("sha256").update(value).digest("hex") : null;

async function readAccountIdentity(server: AppServer, task: Task)
{
  const { account, userId } = await server.request("account/read", { refreshToken: false });
  if (account?.type !== "chatgpt") throw new AccountError("需要原任务使用的 ChatGPT 登录。");
  const user = hash(userId);
  if (task.identity?.user && user !== task.identity.user) throw new AccountError("登录账户已变更或账户标识缺失。");
  const workspace = hash(account.workspaceName);
  if (task.identity?.workspace && workspace && workspace !== task.identity.workspace)
    throw new AccountError("登录工作区已变更。");
  return { user, workspace: workspace ?? task.identity?.workspace ?? null };
}

async function readQuota(server: AppServer, task: Task, now: () => number,
  account?: Awaited<ReturnType<typeof readAccountIdentity>>)
{
  const identityAccount = account ?? await readAccountIdentity(server, task);
  let response;
  try
  {
    response = await server.request("account/rateLimits/read", { excludeResetCreditDetails: true });
  }
  catch (error)
  {
    const limited = error instanceof AppServerError && error.rateLimited;
    const usageOnly = task.identity?.usage && !task.identity.user;
    if ((!identityAccount.user || usageOnly) && !limited) throw error;
    return { identity: { ...identityAccount, user: usageOnly ? null : identityAccount.user, usage: task.identity?.usage ?? null },
      snapshot: null, limited };
  }
  const identity = { ...identityAccount, usage: hash(response.accountId) };
  if (!identity.user && !identity.usage) throw new AccountError("服务端没有提供可核对的账户标识。");
  if (task.identity?.usage && task.identity.usage !== identity.usage)
  {
    throw new AccountError("登录账户已变更或账户标识缺失。");
  }
  return { identity, snapshot: { ...summarizeRateLimits(response), observedAt: new Date(now()).toISOString() }, limited: false };
}

class AccountError extends Error {}
class CheckpointError extends Error {}

function reportsServiceLimit(raw: RateLimitSnapshot, plan: Task["plan"], model: string | null)
{
  const id = raw.limitId ?? "codex";
  const relevant = id === "codex" || id === plan.limitId || (model !== null && raw.normalModelSlug === model);
  return relevant && hasExplicitQuotaRefusal(raw);
}

function mergeUpdate(raw: RateLimitSnapshot, full: Snapshot | null, now: number, anchor: Snapshot | null = full): Snapshot | null
{
  if (!full) return full;
  const update = summarizeBucket(raw.limitId, raw);
  const current = full.buckets.find(bucket => bucket.limitId === (update.limitId ?? "codex"));
  if (!current) return full;
  const anchored = anchor?.buckets.find(bucket => bucket.limitId === current.limitId);
  const tighter = (previous: typeof current.primary, incoming: typeof update.primary, knownReset: string | null | undefined) =>
  {
    if (!previous?.resetsAt || Date.parse(previous.resetsAt) <= now || !incoming || incoming.remainingPercent === null ||
        incoming.remainingPercent >= (previous.remainingPercent ?? 101) ||
        ((incoming.resetsAt ?? knownReset) !== previous.resetsAt) ||
        (incoming.windowDurationMins && incoming.windowDurationMins !== previous.windowDurationMins))
    {
      return previous;
    }
    return { ...previous, usedPercent: incoming.usedPercent, remainingPercent: incoming.remainingPercent };
  };
  return { ...full, buckets: full.buckets.map(bucket => bucket !== current ? bucket : {
    ...current,
    primary: tighter(current.primary, update.primary, anchored?.primary?.resetsAt),
    secondary: tighter(current.secondary, update.secondary, anchored?.secondary?.resetsAt),
    spendControlReached: current.spendControlReached || update.spendControlReached,
    rateLimitReachedType: current.rateLimitReachedType ?? update.rateLimitReachedType,
  }) };
}

function finishControl(task: Task): boolean {
  if (!task.control) return stopped.has(task.phase);
  task.phase = task.control === "cancel" ? "cancelled" : "paused";
  task.reason = task.control === "cancel" ? "用户取消，保留工作树" : "用户暂停，保留工作树";
  task.control = null;
  return true;
}

function canResumeQuota(task: Task, settings: QuotaSettings | undefined): boolean
{
  return Boolean(task.attempt || !task.quotaWait || task.quotaWait.manual || settings?.autoResume);
}

function matchesBaseline(current: TreeSnapshot, baseline: TreeSnapshot): boolean
{
  return current.head === baseline.head && current.tree === baseline.tree && current.index === baseline.index;
}

function confirmsThreadScope(response: ThreadStartResponse, worktree: string): boolean
{
  return response.cwd === worktree && response.thread?.cwd === worktree && response.approvalPolicy === "never" &&
    response.sandbox?.type === "workspaceWrite" && response.sandbox.networkAccess === false;
}

export class Worker {
  readonly state: State;
  readonly options: WorkerOptions;
  readonly now: () => number;

  constructor(state: State, options: WorkerOptions = {}) {
    this.state = state;
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  private edit(task: Task, change: (current: Task) => void) {
    return this.state.update(task.id, change, this.now());
  }

  private settings(): QuotaSettings | undefined
  {
    try
    {
      return readQuotaSettings(this.state.directory);
    }
    catch
    {
      return undefined;
    }
  }

  async tick(): Promise<Task | undefined> {
    return this.state.exclusive(async () => {
      if (this.options.signal?.aborted) return;
      const settings = this.settings();
      const task = this.state.all().filter(candidate => !stopped.has(candidate.phase) &&
        ((candidate.control && !candidate.attempt) || (canResumeQuota(candidate, settings) &&
          (candidate.next <= this.now() ||
            (settings && candidate.phase === "waiting_quota" && candidate.quotaWait?.reason === "threshold" &&
              JSON.stringify(candidate.quotaWait.settings) !== JSON.stringify(settings))))))
        .sort((a, b) => a.next - b.next)[0];
      if (!task) return;
      try {
        return await this.process(task);
      } catch (error) {
        const reason = message(error);
        return this.edit(task, current => {
          if (!current.attempt && finishControl(current)) return;
          if (error instanceof AppServerError && error.rateLimited && error.method === "turn/start" &&
              current.attempt && !current.attempt.turnId) {
            current.attempt = null;
            if (finishControl(current)) return;
            this.scheduleQuotaWait(current, serviceStop(this.now()), this.settings());
            return;
          }
          if (current.attempt?.verifyStarted || error instanceof AccountError || error instanceof CheckpointError ||
            (current.attempt && current.retries >= 3)) {
            current.phase = "needs_review";
            current.reason = current.attempt ? `执行状态待核对，保留工作树。 ${reason}` : reason;
          } else if (current.attempt) {
            current.retries++;
            current.next = this.now() + Math.min(5000 * 2 ** (current.retries - 1), recheckMs);
            current.reason = `连接中断或回合状态未知，将核对原线程。 ${reason}`;
          } else if (!finishControl(current)) {
            if (current.quotaWait) current.quotaWait.manual = undefined;
            current.phase = "waiting_connection";
            current.retries++;
            current.next = this.now() + Math.min(recheckMs * 2 ** Math.min(current.retries - 1, 3), 120_000);
            current.budget = null;
            current.reason = reason;
          }
        });
      }
    });
  }

  private async process(task: Task): Promise<Task> {
    if (!task.attempt && task.control) return this.edit(task, current => { finishControl(current); });
    if (!canResumeQuota(task, this.settings())) return task;
    if (!task.attempt && !canRunAt(task.plan, this.now())) return this.waitHours(task);
    if (!task.baseline && !existsSync(task.worktree)) {
      mkdirSync(dirname(task.worktree), { recursive: true, mode: 0o700 });
      initWorktree(task.repo, task.worktree, task.base);
    }
    let repo;
    try {
      repo = repository(task.worktree);
    } catch {
      return this.review(task, "原工作树不可用，请检查工作树地址与 Git 仓库。");
    }
    if (repo.path !== task.worktree || repo.common !== task.common) {
      return this.review(task, "工作树路径或 Git 项目发生变化。");
    }
    let currentTree;
    try {
      currentTree = snapshot(task.worktree, task.base);
    } catch {
      return this.review(task, "无法读取工作树或暂存区，请检查 Git 冲突和文件状态。");
    }
    if (currentTree.head !== task.base) return this.review(task, "工作树 HEAD 已变化，请检查保留的改动。");
    if (!task.attempt) {
      if (task.baseline ? !matchesBaseline(currentTree, task.baseline)
        : currentTree.files.length > 0 || currentTree.index !== currentTree.tree) {
        return this.review(task, "工作树有未登记的改动，已暂停并保留文件。", currentTree);
      }
      task = this.edit(task, current => { current.baseline = currentTree; });
    }

    let unexpectedRequest = "";
    let accountChanged = false;
    const server = await AppServer.connect({
      cwd: task.worktree, command: this.options.command, onServerRequest: method => {
        if (/approval|requestUserInput|elicitation/i.test(method)) unexpectedRequest = method;
      },
    });
    const stopWatchingAccount = server.subscribe(event => {
      if (event.method === "account/updated" && event.params.reason !== "workspaceRoutingReady") accountChanged = true;
    });
    const needsReview = () => accountChanged || Boolean(unexpectedRequest);
    const reviewReason = "派发前账户或权限发生变化，需要人工核对。";
    let observation: Awaited<ReturnType<typeof readQuota>> | undefined;
    const updates: { raw: RateLimitSnapshot; anchor: Snapshot | null }[] = [];
    const stopWatchingQuota = server.subscribe(event => {
      if (event.method === "account/rateLimits/updated")
        updates.push({ raw: event.params.rateLimits, anchor: observation?.snapshot ?? null });
    });
    try {
      const account = await readAccountIdentity(server, task);
      let settings = this.settings();
      if (!canResumeQuota(task, settings)) return task;
      if (task.attempt) {
        if (!task.identity?.user || (settings?.enabled && task.identity?.usage))
        {
          if (!settings?.enabled) return this.review(task, "此旧任务需要通过额度账户标识核对原回合。请启用额度监管后重试。");
          const observed = await readQuota(server, task, this.now, account);
          if (!observed.snapshot) throw new Error("原登录账户未确认，稍后重新核对回合。");
        }
        if (needsReview()) return this.review(task, reviewReason);
        return await this.reconcile(task, server, needsReview);
      }

      if (!settings?.enabled && (!account.user || (task.identity?.usage && !task.identity.user)))
      {
        return this.review(task, "当前账户无法通过登录标识核对。请启用额度监管后重试。");
      }
      observation = settings?.enabled ? await readQuota(server, task, this.now, account) : undefined;
      if (needsReview()) return this.review(task, reviewReason);
      const budgetAt = (model: string | null, settings: QuotaSettings | undefined) => {
        const now = this.now();
        const snapshot = updates.reduce((full, { raw, anchor }) => mergeUpdate(raw, full, now, anchor), observation?.snapshot ?? null);
        const limited = settings?.enabled && (observation?.limited || updates.some(({ raw }) => reportsServiceLimit(raw, task.plan, model)));
        const budget = limited ? serviceStop(this.now())
          : budgetFor(snapshot, task.plan, model, this.now(), settings ?? uncheckedSettings);
        task = this.edit(task, current => {
          current.identity = observation?.identity ?? { ...account, usage: current.identity?.usage ?? null };
          current.snapshot = snapshot;
          current.budget = budget;
          current.retries = 0;
        });
        return budget;
      };
      settings = this.settings();
      if (!canResumeQuota(task, settings)) return task;
      let budget = budgetAt(task.model ?? task.plan.model ?? null, settings);
      if (this.shouldWaitForQuota(task, budget, settings)) return this.waitQuota(task, budget, settings);
      const config = { ...localPolicy, model: task.model ?? task.plan.model, cwd: task.worktree };
      const thread = await (task.thread
        ? server.request("thread/resume", { ...config, threadId: task.thread, excludeTurns: true })
        : server.request("thread/start", { ...config, ephemeral: false }));
      if (needsReview()) return this.review(task, reviewReason);
      if ((task.thread && thread.thread.id !== task.thread) || (task.model && thread.model !== task.model) ||
          (task.plan.model && task.plan.model !== thread.model)) return this.review(task, "原线程或选定模型无法确认。");
      if (!confirmsThreadScope(thread, task.worktree)) return this.review(task, "线程的工作目录、沙箱或审批策略无法确认。");
      if (thread.thread.status?.type === "active") return this.review(task, "同一线程已有活跃回合。");

      task = this.edit(task, current => { current.thread = thread.thread.id; current.model = thread.model; });
      settings = this.settings();
      if (!canResumeQuota(task, settings)) return task;
      if (settings?.enabled && !observation)
      {
        observation = await readQuota(server, task, this.now, account);
        if (needsReview()) return this.review(task, reviewReason);
        settings = this.settings();
        if (!canResumeQuota(task, settings)) return task;
      }
      const latest = task.checks.at(-1);
      const baselineRef = task.baselineRef ?? (latest && matchesBaseline(latest.state, currentTree) ? latest.ref : undefined);
      if (latest && baselineRef === latest.ref)
      {
        const artifacts = await Promise.all(latest.artifacts.map(artifact => artifactDigest(task.worktree, artifact.path)));
        if (artifacts.some((artifact, index) => artifact?.sha256 !== latest.artifacts[index].sha256))
        {
          return this.review(task, "上次检查点的实际产物内容已变化。");
        }
      }
      if (needsReview()) return this.review(task, reviewReason);
      let beforeDispatch;
      try
      {
        const currentRepo = repository(task.worktree);
        if (currentRepo.path === task.worktree && currentRepo.common === task.common && currentRepo.base === task.base)
          beforeDispatch = snapshot(task.worktree, task.base);
      }
      catch
      {
        return this.review(task, "派发前无法复核工作树。");
      }
      if (!beforeDispatch) return this.review(task, "派发前工作树身份已变化。");
      if (!matchesBaseline(beforeDispatch, currentTree))
        return this.review(task, "派发前工作树已变化，保留改动。", beforeDispatch);
      if (baselineRef && !checkpointRefMatches(task.worktree, baselineRef, beforeDispatch.tree))
        return this.review(task, "上次检查点的 Git 引用丢失或变化。", beforeDispatch);
      settings = this.settings();
      if (!canResumeQuota(task, settings)) return task;
      budget = budgetAt(thread.model, settings);
      stopWatchingQuota();
      if (this.shouldWaitForQuota(task, budget, settings)) return this.waitQuota(task, budget, settings);
      const selected = chooseStep(task.plan, task.checks.filter(check => check.accepted).map(check => check.step),
        budget, task.partial ?? undefined);
      if (!selected) return this.review(task, "找不到可以接续的步骤，请核对任务计划和检查点。");
      task = this.edit(task, current => {
        if (finishControl(current)) return;
        if (!canRunAt(current.plan, this.now()) || this.options.signal?.aborted) return;
        if (!canResumeQuota(current, this.settings())) return;
        current.attempt = { id: randomUUID(), step: selected.id, turnId: null, verifyStarted: false, quotaPolicy: "trusted" };
        current.quotaWait = undefined;
        current.phase = "running";
        current.reason = `执行 ${selected.id}`;
      });
      if (!task.attempt) return task;
      const result = await this.execute(task, selected, server, needsReview);
      let completed = result.turn;
      if (!result.closure && completed.status === "completed" && completed.itemsView !== "full")
      {
        const last = await this.latestTurn(server, thread.thread.id);
        if (last?.id !== completed.id || last.status !== "completed" || last.itemsView !== "full")
        {
          throw new Error("原回合完整记录尚不可用，稍后重新读取。");
        }
        completed = last;
      }
      return await this.finish(this.state.get(task.id) ?? task, selected, completed,
        needsReview() ? "review" : result.closure);
    } finally {
      stopWatchingQuota();
      stopWatchingAccount();
      await server.close();
    }
  }

  private shouldWaitForQuota(task: Task, budget: Budget, settings: QuotaSettings | undefined): boolean
  {
    if (settings?.enabled === false) return false;
    if (budget.band === "stop") return true;
    if (!task.quotaWait) return false;
    if (task.quotaWait.reason === "threshold" && !settings) return true;
    return budget.band === "unknown" || task.snapshot?.ordinaryUsageAllowed !== true;
  }

  private scheduleQuotaWait(task: Task, budget: Budget, settings: QuotaSettings | undefined)
  {
    const reason = budget.stopReason ?? task.quotaWait?.reason ??
      (budget.band === "stop" && budget.remaining !== null ? "threshold" : "service");
    const retries = task.quotaWait?.reason === reason ? task.quotaWait.retries + 1 : 0;
    task.phase = "waiting_quota";
    task.budget = budget;
    task.quotaWait = { reason, retries, settings: reason === "threshold" ? settings ?? task.quotaWait?.settings : undefined };
    task.next = budget.resetAt === undefined
      ? this.now() + Math.min(recheckMs * 2 ** Math.min(retries, 5), 15 * 60_000)
      : Math.max(this.now() + 1000, budget.nextCheck);
    task.reason = budget.band === "stop" ? budget.reason : "等待确认先前的额度限制已解除";
  }

  private waitQuota(task: Task, budget: Budget, settings: QuotaSettings | undefined)
  {
    return this.edit(task, current => {
      if (finishControl(current)) return;
      this.scheduleQuotaWait(current, budget, settings);
    });
  }

  private waitHours(task: Task) {
    return this.edit(task, current => {
      if (finishControl(current)) return;
      current.phase = "waiting_hours";
      current.reason = "等待允许时段";
      current.next = nextAllowedAt(current.plan, this.now());
    });
  }

  private review(task: Task, reason: string, tree?: Task["unverified"]) {
    return this.edit(task, current => {
      if (finishControl(current)) return;
      current.phase = "needs_review";
      current.reason = reason;
      current.unverified = tree;
    });
  }

  private async latestTurn(server: AppServer, threadId: string)
  {
    const { data } = await server.request("thread/turns/list", {
      threadId, limit: 1, sortDirection: "desc", itemsView: "full",
    });
    return data[0];
  }

  private async reconcile(task: Task, server: AppServer, needsReview: () => boolean) {
    const attempt = task.attempt;
    if (!attempt || !task.thread) return this.review(task, "缺少原线程或执行意图。");
    if (attempt.verifyStarted) return this.review(task, "验收过程中退出，需人工核对验收命令的结果。");
    const { thread } = await server.request("thread/read", { threadId: task.thread, includeTurns: false });
    const last = await this.latestTurn(server, task.thread);
    if (needsReview()) return this.review(task, "恢复期间账户或权限发生变化，需要人工核对。");
    const matches = last?.itemsView === "full" && (attempt.turnId
      ? last.id === attempt.turnId
      : last.items.some(item => item.type === "userMessage" && (item.clientId === attempt.id ||
          item.content.some(input => input.type === "text" && input.text.startsWith(attemptMarker(attempt.id))))));
    if (thread.id !== task.thread || thread.cwd !== task.worktree || thread.status.type === "active" || !matches || last.status === "inProgress") {
      return this.review(task, "无法确认原回合已结束，保留执行意图供核对。", snapshot(task.worktree, task.base));
    }
    const step = task.plan.steps.find(step => step.id === attempt.step);
    if (!step) return this.review(task, "执行意图引用的步骤已丢失。");
    return this.finish(task, step, last, attempt.closure);
  }

  private prompt(task: Task, step: Step) {
    const last = task.checks.at(-1);
    const handoff = last ? `上次检查点 ${last.step}，${last.reason}，已知改动 ${JSON.stringify(last.state.files)}。` : "";
    return [
      attemptMarker(task.attempt!.id),
      `项目目标 ${task.plan.goal}`,
      `本回合只执行步骤 ${step.id}。 ${step.objective}`,
      `交付 ${JSON.stringify(step.artifacts)}。验收 ${JSON.stringify(step.verify)}。回合结束后调度器独立运行验收。`,
      `收到收尾指令时停在此边界 ${step.safeBoundary}。`,
      handoff,
      "只改当前工作树内本步骤需要的文件，保留已有改动。只做本地文件工作。不要提交 Git、打开外部应用、发送消息、部署或调用外部服务。完成后简述产物、验证和下一步，并结束。",
    ].filter(Boolean).join("\n");
  }

  private async execute(task: Task, step: Step, server: AppServer, needsReview: () => boolean) {
    const attempt = task.attempt!;
    const threadId = task.thread!;
    const pollMs = this.options.pollMs ?? activePollMs;
    const graceMs = this.options.graceMs ?? 20_000;
    let closing: Closure | undefined;
    let closedAt = 0;
    let turnId: string | undefined;
    let lastSnapshot = task.snapshot;
    let ending: Turn | undefined;
    let failure: unknown;
    let nextPoll = Date.now() + (task.budget?.band === "unknown" ? Math.max(pollMs, activeFailureCooldownMs) : pollMs);
    let settings = this.settings();
    let nextSettings = Date.now() + 1000;
    let serviceLimited = false;
    let refreshing: Promise<void> | undefined;
    const updatesDuringRead: RateLimitSnapshot[] = [];
    let accountMismatch = false;
    const activeBudget = (snapshot: Snapshot | null, now: number) => settings?.enabled && serviceLimited
      ? serviceStop(now) : budgetFor(snapshot, task.plan, task.model, now, settings ?? uncheckedSettings);
    const early = new Map<string, Turn>();
    const stop = server.subscribe(event => {
      if (event.method === "turn/completed" && event.params.threadId === threadId) {
        if (!turnId) early.set(event.params.turn.id, event.params.turn);
        else if (turnId === event.params.turn.id) ending = event.params.turn;
      } else if (event.method === "account/rateLimits/updated") {
        const update = event.params.rateLimits;
        serviceLimited ||= reportsServiceLimit(update, task.plan, task.model);
        lastSnapshot = mergeUpdate(update, lastSnapshot, this.now());
        if (refreshing) updatesDuringRead.push(update);
      }
    });
    const monitor = new AbortController();
    const startMs = Date.now();
    try {
      const { turn } = await server.request("turn/start", {
        threadId, clientUserMessageId: attempt.id, input: textInput(this.prompt(task, step)),
        cwd: task.worktree, approvalPolicy: "never",
        sandboxPolicy: { type: "workspaceWrite", writableRoots: [task.worktree], networkAccess: false,
          excludeTmpdirEnvVar: true, excludeSlashTmp: true },
      });
      turnId = turn.id;
      ending = early.get(turn.id) ?? (turn.status !== "inProgress" ? turn : undefined);
      this.edit(task, current => { if (current.attempt) current.attempt.turnId = turn.id; });
      const connection = server.waitFor(delay(30 * 60_000, undefined, { signal: monitor.signal }), 30 * 60_000,
        () => new Error("单个回合超过 30 分钟。"));
      void connection.catch(error => { if (!monitor.signal.aborted) failure = error; });

      while (!ending) {
        if (failure) throw failure;
        const current = this.state.get(task.id)!;
        const now = this.now();
        if (Date.now() >= nextSettings)
        {
          settings = this.settings();
          nextSettings = Date.now() + 1000;
        }
        let budget = activeBudget(lastSnapshot, now);
        if (!closing && budget.band === "stop")
        {
          settings = this.settings();
          budget = activeBudget(lastSnapshot, now);
        }
        const trigger: Closure | undefined = current.control ? "control"
          : this.options.signal?.aborted ? "shutdown"
          : needsReview() || accountMismatch ? "review"
          : !canRunAt(task.plan, now) ? "hours"
          : budget.band === "stop" ? "quota"
          : Date.now() - startMs > 29 * 60_000 ? "shutdown" : undefined;

        if (trigger && !closing) {
          closing = trigger;
          closedAt = Date.now() + graceMs;
          this.edit(task, row => {
            row.phase = "closing";
            row.attempt!.closure = trigger;
            row.reason = `正在收尾 ${closureReason(trigger)}`;
            row.snapshot = lastSnapshot;
            row.budget = budget;
          });
          void server.request("turn/steer", { threadId, expectedTurnId: turn.id,
            input: textInput(`立即收尾，停止开启新操作。到达最近安全边界 ${step.safeBoundary} 后，保存产物并报告进度与下一步，然后结束。`),
          }).catch(() => undefined);
        }
        if (closing && Date.now() >= closedAt) {
          await server.request("turn/interrupt", { threadId, turnId: turn.id }).catch(() => undefined);
          const deadline = Date.now() + 5000;
          while (!ending && !failure && Date.now() < deadline) await delay(50);
          if (!ending) throw new Error("中断后未收到完成通知。");
          break;
        }
        if (settings?.enabled && !closing && !refreshing && Date.now() >= nextPoll)
        {
          settings = this.settings();
          if (!settings?.enabled) continue;
          const anchor = lastSnapshot;
          let nextDelay = Math.max(pollMs, activeFailureCooldownMs);
          refreshing = readQuota(server, current, this.now).then(observed => {
            if (closing || ending) return;
            settings = this.settings();
            if (!settings?.enabled) return;
            serviceLimited ||= observed.limited;
            if (observed.snapshot)
            {
              const now = this.now();
              lastSnapshot = updatesDuringRead.reduce<Snapshot | null>((snapshot, update) =>
                mergeUpdate(update, snapshot, now, anchor), observed.snapshot);
            }
            else lastSnapshot = null;
            const budget = activeBudget(lastSnapshot, this.now());
            if (observed.snapshot && budget.band !== "unknown") nextDelay = pollMs;
            this.edit(task, row => { row.identity = observed.identity; row.snapshot = observed.snapshot ? lastSnapshot : null; row.budget = budget; });
          }).catch(error => {
            if (error instanceof AccountError) accountMismatch = true;
          }).finally(() => {
            nextPoll = Date.now() + nextDelay;
            updatesDuringRead.length = 0;
            refreshing = undefined;
          });
        }
        await delay(Math.min(pollMs, heartbeatMs));
      }
      await refreshing;
      return { turn: ending, closure: needsReview() || accountMismatch ? "review" as const : closing };
    } finally {
      monitor.abort();
      stop();
      await refreshing;
    }
  }

  private async finish(task: Task, step: Step, turn: Turn, closure?: Closure) {
    const attempt = task.attempt!;
    const checked: Verification[] = [];
    let artifacts = (await Promise.all(step.artifacts.map(path => artifactDigest(task.worktree, path)))).filter(item => item !== null);
    let accepted = false;
    const quotaError = ["usageLimitExceeded", "rateLimitExceeded"].includes(String(turn.error?.codexErrorInfo));
    const legacyUnknownStop = closure === "quota" && !attempt.quotaPolicy && task.budget?.band !== "stop";
    if (legacyUnknownStop) closure = undefined;
    const legacyCheckpoint = !closure && !attempt.quotaPolicy && turn.status === "completed" &&
      requestedQuotaCheckpoint(turn, attempt.id);
    let reason = closure ? closureReason(closure) : quotaError ? "服务端报告额度限制" : `回合状态 ${turn.status}`;
    if (legacyCheckpoint)
    {
      reason = "已保留原回合的部分进度，将续做同一步骤";
    }
    else if (turn.status === "completed" && closure !== "review" && artifacts.length === step.artifacts.length &&
        !this.state.get(task.id)?.control && !this.options.signal?.aborted && canRunAt(task.plan, this.now())) {
      this.edit(task, current => {
        current.phase = "validating";
        current.reason = `验收 ${step.id}`;
        current.attempt!.verifyStarted = true;
      });
      const abort = new AbortController();
      const watch = setInterval(() => {
        if (this.state.get(task.id)?.control || this.options.signal?.aborted || !canRunAt(task.plan, this.now())) abort.abort();
      }, 150);
      try {
        for (const argv of step.verify) {
          if (abort.signal.aborted) break;
          const result = await verify(task.worktree, argv, abort.signal);
          checked.push(result);
          if (result.exitCode !== 0 || result.timedOut) break;
        }
      } finally {
        clearInterval(watch);
      }
      artifacts = (await Promise.all(step.artifacts.map(path => artifactDigest(task.worktree, path)))).filter(item => item !== null);
      accepted = !abort.signal.aborted && checked.length === step.verify.length && artifacts.length === step.artifacts.length &&
        checked.every(result => result.exitCode === 0 && !result.timedOut);
      reason = accepted ? "产物存在，验收通过" : "验收未完成或未通过";
    } else if (!closure && turn.status === "completed") {
      reason = "产物缺失或当前无法验收";
    }
    const ref = `refs/quota-awareness/${task.id}/${attempt.id}`;
    let tree;
    try
    {
      tree = snapshot(task.worktree, task.base);
      if (tree.head === task.base) persistCheckpointRef(task.worktree, ref, tree.tree);
    }
    catch
    {
      throw new CheckpointError("无法写入或核对 Git 检查点，保留工作树与原回合记录。");
    }
    if (tree.head !== task.base) return this.review(task, "回合改变了 HEAD，保留产物并等待核对。");
    const checkpoint: Checkpoint = { attempt: attempt.id, step: step.id, thread: task.thread, turn: turn.id,
      accepted, at: this.now(), state: tree, ref, artifacts, verification: checked, reason };
    return this.edit(task, current => {
      current.checks.push(checkpoint);
      current.baseline = tree;
      current.baselineRef = ref;
      current.unverified = undefined;
      current.attempt = null;
      current.retries = 0;
      current.partial = accepted ? null : step.id;
      current.reason = reason;
      current.next = this.now();
      if (finishControl(current)) return;
      const acceptedSteps = new Set(current.checks.filter(check => check.accepted).map(check => check.step));
      if (task.plan.steps.every(step => acceptedSteps.has(step.id))) {
        current.phase = "complete";
        current.reason = "所有步骤均已验收";
      } else if (closure === "quota" || quotaError) {
        this.scheduleQuotaWait(current, quotaError ? serviceStop(this.now()) : (current.budget ?? serviceStop(this.now())), this.settings());
      } else if (closure === "hours" || !canRunAt(current.plan, this.now())) {
        current.phase = "waiting_hours";
        current.next = nextAllowedAt(current.plan, this.now());
      } else if (closure === "shutdown" || accepted || legacyCheckpoint || legacyUnknownStop) {
        current.phase = "ready";
      } else {
        current.phase = "needs_review";
      }
    });
  }
}

function closureReason(closure: Closure) {
  return {
    quota: "额度达到暂停阈值或服务端限制",
    hours: "允许时段已结束",
    control: "收到用户暂停或取消",
    review: "账户或权限需要人工核对",
    shutdown: "服务停止或到达回合时限",
  }[closure];
}
