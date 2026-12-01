import { posix } from "node:path";

export const costs = { low: 3, medium: 10, high: 20 } as const;
export type Step = {
  id: string;
  objective: string;
  cost: keyof typeof costs;
  priority: number;
  dependsOn: string[];
  artifacts: string[];
  verify: string[][];
  safeBoundary: string;
  shortQuotaGraceSeconds?: number;
};
export type TaskPlan = {
  goal: string;
  model?: string;
  limitId?: string;
  windowsMinutes: number[];
  timezone: string;
  hours: { days: number[]; start: string; end: string }[];
  steps: Step[];
};
export const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const timePattern = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("任务计划包含无效的对象。");
  return value as Record<string, unknown>;
}

function string(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new Error(`${field} 必须是非空字符串。`);
  return value;
}

function list<T>(value: unknown, field: string, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) throw new Error(`${field} 必须是数组。`);
  return value.map(parse);
}

function integer(value: unknown, field: string, low: number, high: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < low || value > high) {
    throw new Error(`${field} 必须是 ${low} 至 ${high} 的整数。`);
  }
  return value;
}

function artifactPath(value: unknown): string {
  const path = string(value, "artifacts");
  if (path.includes("\\") || path.split("/").some(part => !part || part === ".." || part === "." || part.toLowerCase() === ".git") ||
      posix.isAbsolute(path) || /[\u0000-\u001f]/.test(path)) throw new Error(`无效的产物路径 ${path}。`);
  return path;
}

export function parsePlan(input: unknown): TaskPlan {
  const raw = object(input);
  const goal = string(raw.goal, "goal");
  const timezone = string(raw.timezone, "timezone");
  new Intl.DateTimeFormat("en", { timeZone: timezone });
  const hours = list(raw.hours, "hours", entry => {
    const hour = object(entry);
    const days = list(hour.days, "days", day => integer(day, "day", 1, 7));
    const start = string(hour.start, "start");
    const end = string(hour.end, "end");
    if (!days.length || !timePattern.test(start) || !(timePattern.test(end) || end === "24:00") || start === end) {
      throw new Error("允许时段需要有效的星期和起止时间。星期一为 1，结束时间可为 24:00。");
    }
    return { days, start, end };
  });
  const windowsMinutes = [...new Set(list(raw.windowsMinutes ?? [300, 10_080], "windowsMinutes",
    value => integer(value, "windowsMinutes", 1, 525_600)))];
  const steps = list(raw.steps, "steps", entry => {
    const step = object(entry);
    const id = string(step.id, "step.id");
    const cost = step.cost;
    if (!idPattern.test(id) || (cost !== "low" && cost !== "medium" && cost !== "high")) throw new Error(`步骤 ID 或成本无效 ${id}。`);
    const verify = list(step.verify, "verify", command => {
      const args = list(command, "verify argv", argument => typeof argument === "string" && !argument.includes("\0")
        ? argument : string(argument, "verify argument"));
      string(args[0], "verify executable");
      return args;
    });
    const artifacts = list(step.artifacts, "artifacts", artifactPath);
    if (!verify.length || !artifacts.length) throw new Error(`步骤 ${id} 需要产物和至少一条验收命令。`);
    return {
      id, cost, artifacts, verify,
      priority: integer(step.priority ?? 0, "priority", -1000, 1000),
      objective: string(step.objective, "objective"),
      safeBoundary: string(step.safeBoundary, "safeBoundary"),
      shortQuotaGraceSeconds: step.shortQuotaGraceSeconds === undefined ? undefined
        : integer(step.shortQuotaGraceSeconds, "shortQuotaGraceSeconds", 0, 30),
      dependsOn: list(step.dependsOn ?? [], "dependsOn", dep => string(dep, "dependsOn")),
    } satisfies Step;
  });
  const unvisited = new Map(steps.map(step => [step.id, step]));
  if (!hours.length || !windowsMinutes.length || !steps.length || unvisited.size !== steps.length) {
    throw new Error("任务需要允许时段、额度窗口和 ID 唯一的步骤。");
  }
  const visited = new Set<string>();
  while (unvisited.size) {
    const ready = [...unvisited.values()].filter(step => step.dependsOn.every(dep => visited.has(dep)));
    if (!ready.length) throw new Error("步骤依赖不存在或形成循环。");
    for (const step of ready) {
      unvisited.delete(step.id);
      visited.add(step.id);
    }
  }
  return {
    goal, timezone, hours, windowsMinutes, steps,
    model: raw.model === undefined ? undefined : string(raw.model, "model"),
    limitId: raw.limitId === undefined ? undefined : string(raw.limitId, "limitId"),
  };
}

const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function allowedTester({ timezone, hours }: TaskPlan) {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  return (time: number) => {
    const parts = formatter.formatToParts(time);
    const part = (type: string) => parts.find(field => field.type === type)?.value;
    const today = weekdays.indexOf(part("weekday") ?? "") + 1;
    const yesterday = today === 1 ? 7 : today - 1;
    const clock = `${part("hour")}:${part("minute")}`;
    return hours.some(({ days, start, end }) => start < end
      ? days.includes(today) && clock >= start && clock < end
      : (days.includes(today) && clock >= start) || (days.includes(yesterday) && clock < end));
  };
}

export function canRunAt(plan: TaskPlan, time: number): boolean {
  return allowedTester(plan)(time);
}

export function nextAllowedAt(plan: TaskPlan, now: number): number {
  const allowed = allowedTester(plan);
  if (allowed(now)) return now;
  const max = now + 8 * 86_400_000;
  for (let point = Math.floor(now / 60_000) * 60_000 + 60_000; point <= max; point += 60_000) {
    if (allowed(point)) return point;
  }
  return max;
}
