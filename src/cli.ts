#!/usr/bin/env node
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { checkVersion, resolveCodexRuntime } from "./codex-version.ts";
import { hookOutput } from "./hook.ts";
import { installAgent, uninstallAgent } from "./launch-agent.ts";
import { inspectQuota, probeRestart } from "./probe.ts";
import { notifyOnMac, renderReport, saveReport } from "./report.ts";
import { repository, snapshot } from "./repository.ts";
import { deleteResearchData, exportResearchEvents, researchSources, startResearchRun, stopResearchRun } from "./research-events.ts";
import { openSettingsPanel } from "./settings-panel.ts";
import { State, stateDirectory } from "./state.ts";
import type { Task } from "./state.ts";
import { parsePlan } from "./task-plan.ts";
import { loadWorkCheckpoint, verifyWorkCheckpointArtifacts } from "./work-checkpoint.ts";
import { Worker } from "./worker.ts";

const usage = `用法
  quota-awareness run <plan.json> [--cwd <Git项目>] [--enqueue]
  quota-awareness status [任务ID] [--json]
  quota-awareness pause|resume|cancel <任务ID>
  quota-awareness resume <任务ID> [--accept-changes]
  quota-awareness tick|serve
  quota-awareness install-agent [--print] [--notify]
  quota-awareness uninstall-agent
  quota-awareness limits|watch|probe [--cwd <目录>]
  quota-awareness settings [--print] [--state-dir <路径>]
  quota-awareness checkpoint verify <检查点ID> --cwd <工作目录> [--state-dir <路径>]
  quota-awareness research start --source <来源> --commit <Git SHA> [--state-dir <路径>]
  quota-awareness research stop|export|delete [--state-dir <路径>]

调度命令可用 --state-dir <路径>。watch 可用 --seconds <1-300>，probe 可用 --model。`;

const { values, positionals } = (() => {
  try { return parseArgs({
  allowPositionals: true,
  options: {
    help: { type: "boolean", short: "h" },
    cwd: { type: "string" },
    model: { type: "string" },
    source: { type: "string" },
    commit: { type: "string" },
    seconds: { type: "string" },
    "state-dir": { type: "string" },
    "accept-changes": { type: "boolean" },
    json: { type: "boolean" },
    enqueue: { type: "boolean" },
    print: { type: "boolean" },
    notify: { type: "boolean" },
  },
  }); } catch (error) {
    console.error(error instanceof Error ? error.message : "命令参数无效。");
    process.exit(1);
  }
})();
const [command, target, extra] = positionals;
const allowed = {
  run: ["cwd", "state-dir", "enqueue"], status: ["state-dir", "json"],
  pause: ["state-dir"], resume: ["state-dir", "accept-changes"], cancel: ["state-dir"],
  "hook-context": ["state-dir"], tick: ["state-dir"], serve: ["state-dir"], "install-agent": ["state-dir", "print", "notify"], "uninstall-agent": [],
  limits: ["cwd"], watch: ["cwd", "seconds"], probe: ["cwd", "model"],
  settings: ["state-dir", "print"],
  checkpoint: ["cwd", "state-dir"],
  research: ["state-dir", "source", "commit"],
} as const;

function printStatus(task: Task) {
  const { identity: _identity, ...rest } = task;
  console.log(values.json ? JSON.stringify(rest, null, 2) : renderReport(task));
}

function requireTask(state: State, id: string): Task {
  const task = state.get(id);
  if (!task) throw new Error("找不到任务，请检查任务 ID。");
  return task;
}

async function resolveExistingParents(path: string): Promise<string>
{
  try
  {
    return await realpath(path);
  }
  catch (error)
  {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) throw error;
    return join(await resolveExistingParents(parent), basename(path));
  }
}

async function prepareRun(path: string, directory: string)
{
  const plan = parsePlan(JSON.parse(await readFile(resolve(path), "utf8")));
  const repo = repository(await realpath(values.cwd ?? process.cwd()));
  const statePath = await resolveExistingParents(directory);
  const fromRepo = relative(repo.path, statePath);
  if (!isAbsolute(fromRepo) && fromRepo !== ".." && !fromRepo.startsWith("../"))
  {
    throw new Error("调度状态目录须位于 Git 项目之外。");
  }
  if (!values.enqueue) checkVersion();
  return { plan, repo, statePath };
}

function persistReport(state: State, task: Task): void {
  try {
    saveReport(state.directory, state.get(task.id) ?? task);
  } catch (error) {
    console.error(`无法更新本地报告文件，仍可用 status 查看。 ${error instanceof Error ? error.message : ""}`);
  }
}

async function control(state: State, id: string, action: "pause" | "resume" | "cancel") {
  const task = requireTask(state, id);
  if (task.phase === "complete" || task.phase === "cancelled") throw new Error("任务已经结束。");
  if (values["accept-changes"]) {
    if (task.phase !== "needs_review" || task.attempt) {
      throw new Error("只有已结束回合的待核对工作树可以手动接受改动。");
    }
    const updated = await state.exclusive(async () => {
      const repo = repository(task.worktree);
      if (repo.path !== task.worktree || repo.common !== task.common || repo.base !== task.base) {
        throw new Error("工作树身份或 HEAD 已变化，需先恢复到原 Git 基准。");
      }
      const ref = `refs/quota-awareness/${task.id}/manual-${Date.now()}`;
      const tree = snapshot(task.worktree, task.base, ref);
      return state.update(id, current => {
        if (current.phase !== "needs_review" || current.attempt || current.control) throw new Error("任务状态已变化。");
        current.baseline = tree;
        current.baselineRef = ref;
        current.unverified = undefined;
        current.phase = "ready";
        current.next = Date.now();
        current.reason = "用户接受工作树现有改动";
      });
    });
    if (!updated) throw new Error("调度器正在工作，请稍后重试。");
    return updated;
  }
  return state.update(id, current => {
    if (current.phase === "complete" || current.phase === "cancelled") throw new Error("任务已经结束。");
    if (action === "resume") {
      if (!["paused", "waiting_quota", "waiting_connection", "waiting_hours", "needs_review"].includes(current.phase)) {
        throw new Error("该任务没有处于等待或暂停状态。");
      }
      current.control = null;
      if (current.quotaWait) current.quotaWait.manual = true;
      current.phase = "ready";
      current.next = Date.now();
      current.reason = current.attempt ? "重新核对原回合" : "用户请求继续";
      return;
    }
    if (!current.attempt || current.phase === "needs_review") {
      current.phase = action === "pause" ? "paused" : "cancelled";
      current.control = null;
      current.reason = `用户${action === "pause" ? "暂停" : "取消"}，保留工作树`;
      return;
    }
    current.control = action;
    current.reason = `已请求${action === "pause" ? "暂停" : "取消"}，等待当前回合收尾`;
  });
}

async function main() {
  if (values.help || !command) { console.log(usage); return; }
  if (!Object.hasOwn(allowed, command)) throw new Error("未知命令。使用 --help 查看用法。");
  const options: readonly string[] = allowed[command as keyof typeof allowed];
  if (Object.keys(values).some(key => !options.includes(key))) throw new Error("命令使用了不适用的选项。");
  if (command === "checkpoint")
  {
    if (target !== "verify" || !extra || positionals.length !== 3 || !values.cwd?.trim())
    {
      throw new Error("请指定 checkpoint verify <检查点ID> --cwd <工作目录>。");
    }
    const checkpoint = await loadWorkCheckpoint(extra, stateDirectory(values["state-dir"]));
    const result = await verifyWorkCheckpointArtifacts(checkpoint, values.cwd);
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== "verified") process.exitCode = 1;
    return;
  }
  const requiresId = ["run", "pause", "resume", "cancel"].includes(command);
  if (extra || (requiresId && !target) || (!requiresId && !["status", "research"].includes(command) && target)) throw new Error("命令参数无效。");

  if (command === "limits" || command === "watch" || command === "probe") {
    const cwd = await realpath(values.cwd ?? process.cwd());
    const seconds = Number(values.seconds ?? "30");
    if (command === "watch" && (!Number.isInteger(seconds) || seconds < 1 || seconds > 300)) {
      throw new Error("--seconds 必须是 1 至 300 的整数。");
    }
    if (values.model !== undefined && !values.model.trim()) throw new Error("--model 不能为空。");
    const codexVersion = command === "probe" ? checkVersion() : resolveCodexRuntime().version;
    const result = command === "probe" ? await probeRestart({ cwd }, values.model)
      : await inspectQuota({ cwd }, command === "watch" ? seconds : 0);
    console.log(JSON.stringify({ codexVersion, platform: process.platform, ...result }, null, 2));
    return;
  }

  const directory = stateDirectory(values["state-dir"]);
  if (command === "research")
  {
    if (target === "start")
    {
      const source = researchSources.parse(values.source);
      if (!values.commit) throw new Error("请通过 --commit 指定执行版本。");
      console.log(startResearchRun(directory, { source, commit: values.commit }));
      return;
    }
    if (values.source || values.commit) throw new Error("这些选项只用于 research start。");
    if (target === "stop") stopResearchRun(directory);
    else if (target === "delete") deleteResearchData(directory);
    else if (target === "export")
    {
      for (const event of exportResearchEvents(directory))
      {
        if (!process.stdout.write(JSON.stringify(event) + "\n"))
        {
          await new Promise<void>(resolve => process.stdout.once("drain", resolve));
        }
      }
    }
    else throw new Error("请选择 research start、stop、export 或 delete。");
    return;
  }
  if (command === "settings")
  {
    await openSettingsPanel(directory, values.print ?? false);
    return;
  }
  if (command === "hook-context") {
    const output = await hookOutput(directory).catch(() => undefined);
    if (output) console.log(JSON.stringify(output));
    return;
  }
  if (command === "install-agent") { console.log(installAgent(directory, values.print ?? false, values.notify ?? false)); return; }
  if (command === "uninstall-agent") { uninstallAgent(); return; }
  if (command === "status" && !State.exists(directory)) {
    if (target) throw new Error("找不到任务，请检查任务 ID。");
    console.log(values.json ? "[]" : "暂无任务。");
    return;
  }

  const run = command === "run" ? await prepareRun(target!, directory) : undefined;
  const state = new State(run?.statePath ?? directory, command === "status");
  const shutdown = new AbortController();
  const handleSignal = () => shutdown.abort();
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
  try {
    if (command === "status") {
      if (target) printStatus(requireTask(state, target));
      else if (values.json) console.log(JSON.stringify(state.all().map(({ id, phase, repo, reason }) => ({ id, phase, repo, reason })), null, 2));
      else for (const task of state.all()) console.log(`${task.id}  ${task.phase}  ${task.plan.goal}`);
      return;
    }
    if (command === "pause" || command === "resume" || command === "cancel") {
      const task = await control(state, target, command);
      persistReport(state, task);
      printStatus(task);
      return;
    }
    const worker = new Worker(state, { signal: shutdown.signal });
    if (run) {
      const task = state.create(run.repo, run.plan);
      persistReport(state, task);
      console.error(`已登记任务 ${task.id}`);
      if (!values.enqueue) {
        const result = await worker.tick();
        if (result) persistReport(state, result);
      }
      printStatus(requireTask(state, task.id));
      return;
    }
    checkVersion();
    do {
      const previous = new Map(state.all().map(task => [task.id, task.phase]));
      const result = await worker.tick();
      if (result) {
        persistReport(state, result);
        console.log(`${new Date().toISOString()} ${result.id} ${result.phase} ${result.reason}`);
        const phase = previous.get(result.id);
        if (phase !== result.phase && (result.phase === "waiting_quota" || result.phase === "complete" ||
            (phase === "waiting_quota" && result.phase === "ready"))) {
          notifyOnMac(`${result.id.slice(0, 8)} · ${result.reason}`);
        }
      }
      if (command === "serve" && !shutdown.signal.aborted) {
        await delay(result?.phase === "ready" ? 100 : 5000, undefined, { signal: shutdown.signal }).catch(error => {
          if (!shutdown.signal.aborted) throw error;
        });
      }
    } while (command === "serve" && !shutdown.signal.aborted);
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
    state.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "命令执行失败。");
  process.exitCode = 1;
}
