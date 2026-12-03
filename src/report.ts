import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Task } from "./state.ts";

const labels = {
  ready: "可执行", waiting_quota: "等待额度", waiting_connection: "等待连接", waiting_hours: "等待允许时段",
  running: "执行中", closing: "收尾中", validating: "验收中", paused: "手动暂停",
  needs_review: "需要核对", complete: "完成", cancelled: "已取消",
};

export function nextSteps(task: Task) {
  const done = new Set(task.checks.filter(check => check.accepted).map(check => check.step));
  return task.plan.steps.filter(step => !done.has(step.id) && step.dependsOn.every(dep => done.has(dep)))
    .sort((a, b) => b.priority - a.priority);
}

export function renderReport(task: Task): string {
  const done = task.checks.filter(check => check.accepted);
  const last = task.checks.at(-1);
  const next = task.attempt ? task.plan.steps.find(step => step.id === task.attempt?.step)
    : task.plan.steps.find(step => step.id === task.partial) ?? nextSteps(task)[0];
  const format = new Intl.DateTimeFormat("zh-CN", { timeZone: task.plan.timezone, dateStyle: "short", timeStyle: "medium" });
  return [
    `# ${task.plan.goal}`, "",
    `- 任务 ID ${task.id}`,
    `- 状态 ${labels[task.phase]} · ${task.reason}`,
    `- 已验收 ${done.length}/${task.plan.steps.length}${done.length ? " · " + done.map(check => check.step).join("、") : ""}`,
    `- 工作树 ${task.worktree}`,
    `- Git 基准 ${task.base}`,
    task.thread ? `- 线程 ${task.thread}` : "",
    task.attempt ? `- 待核对的回合 ${task.attempt.turnId ?? task.attempt.id}` : "",
    task.snapshot ? `- 额度快照 ${format.format(Date.parse(task.snapshot.observedAt))} · ${task.plan.timezone} · 最低余量 ${task.budget?.remaining ?? "未知"}${task.budget?.remaining != null ? "%" : ""}` : "",
    ["waiting_quota", "waiting_connection", "waiting_hours"].includes(task.phase)
      ? `- 下次检查 ${format.format(task.next)} · ${task.plan.timezone}` : "",
    last ? `- 最近检查点 ${last.step} · ${last.reason} · ${last.ref}` : "",
    last?.state.files.length ? `- 改动 ${last.state.files.map(path => JSON.stringify(path)).join("、")}` : "",
    task.unverified?.files.length ? `- 待核对的工作树路径 ${task.unverified.files.map(path => JSON.stringify(path)).join("、")}` : "",
    ...last?.artifacts.map(item => `- 产物 ${item.path} · SHA-256 ${item.sha256}`) ?? [],
    ...last?.verification.map(run => `- 验收 ${JSON.stringify(run.argv)} · ${run.timedOut ? "超时" : "退出码 " + (run.exitCode ?? run.signal ?? "未知")}`) ?? [],
    next && task.phase !== "cancelled" ? `- 下一步 ${next.id} · ${next.objective} · 验收 ${JSON.stringify(next.verify)}` : "",
  ].filter(Boolean).join("\n");
}

export function saveReport(directory: string, task: Task): void {
  const reports = join(directory, "reports");
  mkdirSync(reports, { recursive: true, mode: 0o700 });
  const temp = join(reports, `.${task.id}-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, renderReport(task) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, join(reports, `${task.id}.md`));
  } finally {
    rmSync(temp, { force: true });
  }
}

export function notifyOnMac(text: string): void {
  if (process.platform !== "darwin" || process.env.QUOTA_NOTIFY !== "1") return;
  const script = 'on run argv\n  display notification (item 1 of argv) with title "Codex 额度感知"\nend run';
  const child = spawn("/usr/bin/osascript", ["-e", script, text], { stdio: "ignore" });
  child.once("error", () => undefined);
  child.unref();
}
