import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { ClientRequest } from "../.generated/ClientRequest.ts";
import type { InitializeResponse } from "../.generated/InitializeResponse.ts";
import type { ServerNotification } from "../.generated/ServerNotification.ts";
import type { GetAccountRateLimitsResponse } from "../.generated/v2/GetAccountRateLimitsResponse.ts";
import type { GetAccountResponse } from "../.generated/v2/GetAccountResponse.ts";
import type { ConfigReadResponse } from "../.generated/v2/ConfigReadResponse.ts";
import type { ThreadResumeResponse } from "../.generated/v2/ThreadResumeResponse.ts";
import type { ThreadReadResponse } from "../.generated/v2/ThreadReadResponse.ts";
import type { ThreadStartResponse } from "../.generated/v2/ThreadStartResponse.ts";
import type { ThreadTurnsListResponse } from "../.generated/v2/ThreadTurnsListResponse.ts";
import type { TurnInterruptResponse } from "../.generated/v2/TurnInterruptResponse.ts";
import type { TurnStartResponse } from "../.generated/v2/TurnStartResponse.ts";
import type { TurnSteerResponse } from "../.generated/v2/TurnSteerResponse.ts";
import { resolveCodexRuntime } from "./codex-version.ts";

type Responses = {
  initialize: InitializeResponse;
  "account/read": GetAccountResponse;
  "account/rateLimits/read": GetAccountRateLimitsResponse;
  "config/read": ConfigReadResponse;
  "thread/start": ThreadStartResponse;
  "thread/read": ThreadReadResponse;
  "thread/resume": ThreadResumeResponse;
  "thread/turns/list": ThreadTurnsListResponse;
  "turn/start": TurnStartResponse;
  "turn/steer": TurnSteerResponse;
  "turn/interrupt": TurnInterruptResponse;
};

type Method = keyof Responses;
type Params<M extends Method> = Extract<ClientRequest, { method: M }>["params"];
type Listener = (notification: ServerNotification) => void;
type Pending = {
  method: Method;
  resolve(result: unknown): void;
  reject(error: Error): void;
};
type Message = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: unknown };

function diagnostic(message: string): string {
  if (/unable to open database file|failed to initialize sqlite/i.test(message)) {
    return "SQLite 状态目录无法打开";
  }
  if (/operation not permitted|permission denied|read-only file system/i.test(message)) {
    return "当前环境限制了 App Server 访问所需的本地路径";
  }
  const status = message.match(/\bHTTP(?: status)?[ /:]+(401|403|407|429|500|502|503|504)\b/i)?.[1];
  return status ? `HTTP ${status}` : "";
}

export type AppServerOptions = {
  cwd: string;
  signal?: AbortSignal;
  runtimeTimeoutMs?: number;
  command?: { binary: string; args: string[] };
  onServerRequest?: (method: string) => void;
};

const quotaErrorCodes = new Set(["usageLimitExceeded", "rateLimitExceeded"]);

export class AppServerError extends Error {
  readonly method: Method;
  readonly rateLimited: boolean;

  constructor(method: Method, error: { code?: number; message?: string; data?: { codexErrorInfo?: unknown } }) {
    const reason = typeof error.message === "string" ? error.message : "";
    const detail = diagnostic(reason);
    super(`${method} 失败（JSON-RPC ${error.code ?? "未知错误"}）${detail ? `，${detail}` : ""}。`);
    this.method = method;
    const errorInfo = error.data?.codexErrorInfo;
    this.rateLimited = typeof errorInfo === "string" ? quotaErrorCodes.has(errorInfo) : quotaErrorCodes.has(reason.trim());
  }
}

export class AppServer {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<Listener>();
  private readonly exited: Promise<Error>;
  private readonly onServerRequest?: AppServerOptions["onServerRequest"];
  private sequence = 0;
  private failure: Error | undefined;
  private stderr = "";
  private home: string | null = null;

  get codexHome(): string | null
  {
    return this.home;
  }

  private constructor({ cwd, signal, runtimeTimeoutMs, onServerRequest, command }: AppServerOptions) {
    this.onServerRequest = onServerRequest;
    const { binary, args } = command ?? { binary: resolveCodexRuntime(runtimeTimeoutMs).binary, args: ["app-server", "--listen", "stdio://"] };
    signal?.throwIfAborted();
    this.child = spawn(binary, args, { cwd, stdio: "pipe", signal });
    this.child.stderr.setEncoding("utf8").on("data", chunk => {
      this.stderr = (this.stderr + chunk).slice(-4096);
    });
    this.exited = new Promise(resolve => {
      this.child.once("close", (code, signal) => {
        const detail = diagnostic(this.stderr);
        const error = new Error(`App Server 已退出（${signal ?? code ?? "未知状态"}）${detail ? `，${detail}` : ""}。`);
        this.fail(error);
        resolve(this.failure ?? error);
      });
    });
    this.child.once("error", () => this.fail(new Error("无法启动 Codex App Server。")));
    this.child.stdin.on("error", () => {
      // The process close event carries the startup failure when the pipe has just closed.
      if (this.child.exitCode === null && this.child.signalCode === null) {
        this.fail(new Error("App Server 输入管道已断开。"));
      }
    });
    const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    lines.on("line", line => this.receive(line));
    lines.on("error", () => this.fail(new Error("无法读取 App Server 输出。")));
  }

  static async connect(options: AppServerOptions): Promise<AppServer> {
    const server = new AppServer(options);
    try {
      const initialized = await server.request("initialize", {
        clientInfo: { name: "quota_awareness_probe", title: "Quota Awareness", version: "0.1.0" },
        capabilities: null,
      });
      server.home = typeof initialized?.codexHome === "string" ? initialized.codexHome : null;
      server.send({ method: "initialized" });
      return server;
    } catch (error) {
      await server.close();
      throw error;
    }
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  private send(message: Message): void {
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  private receive(line: string): void {
    if (!line.trim()) return;
    let message: Message;
    try {
      const decoded: unknown = JSON.parse(line);
      if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) throw new Error();
      message = decoded;
    } catch {
      this.fail(new Error("App Server 返回了无效的 JSON-RPC 消息。"));
      return;
    }
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        this.send({ id: message.id, error: { code: -32601, message: "Unsupported server request" } });
        this.onServerRequest?.(message.method);
        return;
      }
      for (const listener of this.listeners)
      {
        try
        {
          listener(message as ServerNotification);
        }
        catch
        {
          this.fail(new Error("App Server 通知与当前协议不兼容。"));
          return;
        }
      }
      return;
    }
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (message.error) {
      pending.reject(new AppServerError(pending.method, message.error as ConstructorParameters<typeof AppServerError>[1]));
    } else if ("result" in message) {
      pending.resolve(message.result);
    } else {
      pending.reject(new Error(`${pending.method} 的响应缺少 result。`));
    }
  }

  request<M extends Method>(method: M, params: Params<M>): Promise<Responses[M]> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.sequence;
    return new Promise<Responses[M]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 请求超时。`));
      }, 20_000);
      this.pending.set(id, {
        method,
        resolve(result) {
          clearTimeout(timer);
          resolve(result as Responses[M]);
        },
        reject(error) {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.send({ id, method, params });
    });
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async waitFor<T>(result: Promise<T>, timeoutMs: number, onTimeout: () => Error): Promise<T> {
    const timer = new AbortController();
    try {
      return await Promise.race([
        result,
        this.exited.then(error => { throw error; }),
        delay(timeoutMs, undefined, { signal: timer.signal, ref: false }).then(() => { throw onTimeout(); }),
      ]);
    } finally {
      timer.abort();
    }
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    if (await this.waitForExit(1500)) return;
    this.child.kill("SIGTERM");
    if (await this.waitForExit(1000)) return;
    this.child.kill("SIGKILL");
    if (!(await this.waitForExit(1000))) throw new Error("无法确认旧 App Server 进程已退出。");
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    return Promise.race([this.exited.then(() => true), delay(timeoutMs, false, { ref: false })]);
  }
}
