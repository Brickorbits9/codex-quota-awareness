import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Budget, Snapshot } from "./budget.ts";
import type { QuotaSettings } from "./settings.ts";
import type { TaskPlan } from "./task-plan.ts";
import type { TreeSnapshot, Verification } from "./repository.ts";
import { openReadOnlyStateDatabase, openStateDatabase } from "./state-database.ts";
import { recordResearchEvent } from "./research-events.ts";

export type Phase = "ready" | "waiting_quota" | "waiting_connection" | "waiting_hours" | "running" | "closing" |
  "validating" | "paused" | "needs_review" | "complete" | "cancelled";
const waitingTransitions: readonly Phase[] = ["ready", "waiting_quota", "waiting_connection", "waiting_hours",
  "running", "paused", "needs_review", "cancelled"];
const finishedAttemptTransitions: readonly Phase[] = ["ready", "waiting_quota", "waiting_hours", "paused", "needs_review",
  "complete", "cancelled"];
const phaseTransitions: Record<Phase, readonly Phase[]> = {
  ready: [...waitingTransitions, "validating", "complete"],
  waiting_quota: waitingTransitions,
  waiting_connection: waitingTransitions,
  waiting_hours: waitingTransitions,
  running: ["closing", "validating", ...finishedAttemptTransitions],
  closing: ["validating", ...finishedAttemptTransitions],
  validating: finishedAttemptTransitions,
  paused: ["ready", "cancelled"],
  needs_review: ["ready", "paused", "cancelled"],
  complete: [],
  cancelled: [],
};
export type Closure = "quota" | "hours" | "control" | "review" | "shutdown";
export type Attempt = { id: string; step: string; turnId: string | null; verifyStarted: boolean; closure?: Closure;
  quotaPolicy?: "trusted" };
export type Checkpoint = {
  attempt: string;
  step: string;
  thread: string | null;
  turn: string | null;
  accepted: boolean;
  at: number;
  state: TreeSnapshot;
  ref: string;
  artifacts: { path: string; sha256: string }[];
  verification: Verification[];
  reason: string;
  quotaDeferral?: { remaining: number; resetAt: number | null };
};
export type Task = {
  id: string;
  repo: string;
  common: string;
  worktree: string;
  base: string;
  plan: TaskPlan;
  phase: Phase;
  control: "pause" | "cancel" | null;
  checks: Checkpoint[];
  attempt: Attempt | null;
  partial: string | null;
  thread: string | null;
  model: string | null;
  identity: { user: string | null; usage: string | null; workspace?: string | null } | null;
  baseline: TreeSnapshot | null;
  baselineRef?: string;
  unverified?: TreeSnapshot;
  snapshot: Snapshot | null;
  budget: Budget | null;
  quotaWait?: { reason: NonNullable<Budget["stopReason"]>; retries: number; settings?: QuotaSettings; manual?: boolean };
  reason: string;
  next: number;
  retries: number;
  updated: number;
};
function readTask(payload: unknown): Task
{
  const task = JSON.parse(String(payload)) as Task;
  if (task.phase !== "waiting_quota" || task.quotaWait) return task;
  if (task.budget?.band === "stop")
  {
    task.quotaWait = { reason: task.budget.remaining === null ? "service" : "threshold", retries: 0 };
  }
  else if (task.reason === "服务端拒绝发起回合，等待重新读取额度" || task.reason === "服务端报告额度限制")
  {
    task.quotaWait = { reason: "service", retries: 0 };
  }
  return task;
}

export function stateDirectory(input?: string): string {
  return resolve(input ?? process.env.QUOTA_STATE_DIR ?? join(homedir(), ".local", "share", "codex-quota-awareness"));
}

export class State {
  readonly directory: string;
  private readonly db: DatabaseSync;

  constructor(directory: string, readOnly = false) {
    if (!readOnly) mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.directory = realpathSync(directory);
    const path = join(this.directory, "state.sqlite");
    this.db = readOnly ? openReadOnlyStateDatabase(path, 500) : openStateDatabase(path, 5000);
    if (!readOnly) this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, repo TEXT NOT NULL, phase TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS active_repo ON tasks (repo) WHERE phase NOT IN ('complete','cancelled');
      CREATE TABLE IF NOT EXISTS events (sequence INTEGER PRIMARY KEY, task TEXT NOT NULL, at INTEGER NOT NULL, message TEXT NOT NULL);
    `);
  }

  close() { this.db.close(); }

  static exists(directory: string) { return existsSync(join(directory, "state.sqlite")); }

  get(id: string): Task | undefined {
    const row = this.db.prepare("SELECT payload FROM tasks WHERE id = ?").get(id);
    return row && readTask(row.payload);
  }

  all(): Task[] {
    return this.db.prepare("SELECT payload FROM tasks ORDER BY rowid DESC").all().map(row => readTask(row.payload));
  }

  private transaction<T>(action: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  create(repo: { path: string; common: string; base: string }, plan: TaskPlan, now = Date.now()): Task {
    const id = randomUUID();
    const task: Task = {
      id, repo: repo.path, common: repo.common, worktree: join(this.directory, "worktrees", id),
      base: repo.base, plan, phase: "ready", control: null, checks: [], attempt: null,
      partial: null, thread: null, model: null, identity: null, baseline: null, snapshot: null,
      budget: null, reason: "任务已登记", next: now, retries: 0, updated: now,
    };
    return this.transaction(() => {
      if (this.db.prepare("SELECT id FROM tasks WHERE repo = ? AND phase NOT IN ('complete','cancelled')").get(repo.common)) {
        throw new Error("该 Git 项目已有活动任务。");
      }
      this.db.prepare("INSERT INTO tasks VALUES (?, ?, ?, ?)").run(id, repo.common, task.phase, JSON.stringify(task));
      this.record(id, now, task.reason);
      return task;
    });
  }

  update(id: string, edit: (current: Task) => void, now = Date.now()): Task {
    const { task, phase, checkpointed, resumed } = this.transaction(() => {
      const task = this.get(id);
      if (!task) throw new Error("找不到任务。");
      const phase = task.phase;
      const checkCount = task.checks.length;
      const quotaWait = Boolean(task.quotaWait);
      const previous = [task.phase, task.reason, task.control, task.checks.length].join(":");
      edit(task);
      if (phase !== task.phase && !phaseTransitions[phase]?.includes(task.phase))
      {
        throw new Error(`无效的任务状态转换 ${phase} → ${task.phase}。`);
      }
      task.updated = now;
      this.db.prepare("UPDATE tasks SET phase = ?, payload = ? WHERE id = ?").run(task.phase, JSON.stringify(task), id);
      if (previous !== [task.phase, task.reason, task.control, task.checks.length].join(":")) this.record(id, now, task.reason);
      return { task, phase, checkpointed: task.checks.length > checkCount, resumed: quotaWait && phase !== "running" && task.phase === "running" };
    });
    if (checkpointed) recordResearchEvent(this.directory, { type: "task_transition", to: "checkpoint" });
    if (phase !== task.phase)
    {
      const to = task.phase === "waiting_quota" ? "quota_wait" : task.phase === "complete" ? "completed"
        : task.phase === "needs_review" ? "needs_attention" : resumed ? "resumed" : undefined;
      if (to) recordResearchEvent(this.directory, { type: "task_transition", to });
    }
    return task;
  }

  private record(id: string, at: number, message: string) {
    this.db.prepare("INSERT INTO events (task, at, message) VALUES (?, ?, ?)").run(id, at, message);
  }

  async exclusive<T>(action: () => Promise<T>): Promise<T | undefined> {
    // A separate SQLite writer lock survives a long turn without blocking CLI controls.
    // The OS releases it if the process exits. Execution intent lives in the main DB.
    const lock = openStateDatabase(join(this.directory, "worker.sqlite"), 0);
    try {
      try { lock.exec("BEGIN IMMEDIATE"); } catch (error) {
        if (/database is locked/i.test(String(error))) return undefined;
        throw error;
      }
      return await action();
    } finally {
      lock.close();
    }
  }
}
