import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const directory = process.argv[2];
const scenarioPath = join(directory, "settings.json");
const historyPath = join(directory, "history.json");
const events = join(directory, "calls.jsonl");
const thread = { id: "fixture-thread", cwd: process.cwd(), status: { type: "idle" } };
const defaultModel = "fixture-model";
const send = message => process.stdout.write(JSON.stringify(message) + "\n");
const settings = () => JSON.parse(readFileSync(scenarioPath, "utf8"));
const history = () => existsSync(historyPath) ? JSON.parse(readFileSync(historyPath, "utf8")) : [];
let active;
let stickyLow = false;
let refreshRaceReads = 0;

const windows = (short, weekly, shortResetSeconds = 10_000) => ({
  limitId: "codex",
  primary: { usedPercent: 100 - short, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + shortResetSeconds },
  secondary: { usedPercent: 100 - weekly, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 400_000 },
});

function complete(status) {
  const turn = { ...active, itemsView: "full", status, error: null };
  writeFileSync(historyPath, JSON.stringify([...history(), turn]));
  active = undefined;
  send({ method: "turn/completed", params: { threadId: thread.id, turn: { ...turn, items: [], itemsView: "notLoaded" } } });
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const config = settings();
  appendFileSync(events, JSON.stringify({ method, thread: params?.threadId, text: params?.input?.[0]?.text }) + "\n");
  const reply = result => send({ id, result });
  const threadOptions = {
    thread,
    model: defaultModel,
    cwd: config.mode === "wrong-thread-cwd" ? directory : process.cwd(),
    approvalPolicy: "never",
    sandbox: { type: "workspaceWrite", networkAccess: config.mode === "wrong-thread-policy" },
  };
  switch (method) {
    case "initialize":
      reply({ platformOs: process.platform, codexHome: process.env.CODEX_HOME });
      break;
    case "initialized":
      break;
    case "config/read":
      reply({ config: { cli_auth_credentials_store: config.credentialStore ?? "file" } });
      break;
    case "account/read":
      if (config.mode === "account-network")
      {
        send({ id, error: { code: -32000, message: "upstream HTTP 503" } });
        break;
      }
      reply({ account: { type: "chatgpt", planType: "plus", workspaceName: config.workspace }, userId: config.user });
      break;
    case "account/rateLimits/read": {
      if (config.mode === "quota-read-timeout") break;
      if (config.mode === "quota-read-spoof")
      {
        send({ id, error: { code: -32000, message: "upstream did not report usageLimitExceeded" } });
        break;
      }
      if (["network", "network-limited"].includes(config.mode) || (config.mode === "network-active" && active))
      {
        send({ id, error: { code: -32000, message: "upstream HTTP 503" } });
        break;
      }
      if (config.mode === "quota-read-limit")
      {
        send({ id, error: { code: -32000, message: "usage rejected", data: { codexErrorInfo: "usageLimitExceeded" } } });
        break;
      }
      if (config.mode === "quota-refused")
      {
        send({ id, error: { code: -32000, message: "usageLimitExceeded" } });
        break;
      }
      if (config.mode === "quota-read-account-change")
      {
        send({ method: "account/updated", params: { authMode: "chatgpt", reason: "unknown" } });
      }
      const resetSeconds = config.mode === "refresh-race" && active ? 10_000 : config.shortResetSeconds;
      const rateLimits = windows(stickyLow && config.mode === "drop" ? 7 : config.short, config.weekly, resetSeconds);
      if (config.mode === "refresh-race" && active) refreshRaceReads++;
      if (active && (config.mode === "poll-race" || (config.mode === "refresh-race" && refreshRaceReads === 1))) {
        send({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", primary: { usedPercent: 93 } } } });
      }
      reply({ rateLimits, rateLimitsByLimitId: { codex: rateLimits }, ordinaryUsageAllowed: config.mode === "unknown" ? null : config.mode === "missing-usage-status" ? undefined : true,
        accountId: config.mode === "usage-identity-missing" ? null :
          config.mode === "different-usage" ? "different-fixture-usage" : "fixture-usage" });
      if (config.mode === "refresh-race" && active && refreshRaceReads === 2) complete("completed");
      break;
    }
    case "thread/start":
      if (params.sandbox !== "workspace-write" || params.ephemeral !== false) throw new Error("unexpected thread options");
      if (config.mode === "dispatch-race")
      {
        send({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", primary: { usedPercent: 93 } } } });
      }
      if (config.mode === "account-race")
      {
        send({ method: "account/updated", params: { authMode: null, planType: null, reason: null } });
      }
      reply(threadOptions);
      break;
    case "thread/resume":
      if (params.threadId !== thread.id) throw new Error("thread changed");
      if (config.mode === "worktree-drift") writeFileSync("manual.txt", "change during resume\n");
      reply(threadOptions);
      break;
    case "thread/read":
      reply({ thread });
      break;
    case "thread/turns/list":
      reply({ data: history().slice(-1) });
      break;
    case "turn/start": {
      if (params.threadId !== thread.id || !params.sandboxPolicy || params.sandboxPolicy.networkAccess !== false) throw new Error("unexpected turn options");
      if (config.mode === "rejected") {
        send({ id, error: { code: -32000, message: "usageLimitExceeded" } });
        break;
      }
      const turnId = "turn-" + (history().length + 1);
      active = { id: turnId, items: [{ type: "userMessage", clientId: params.clientUserMessageId, content: params.input }] };
      const text = params.input[0].text;
      if (config.mode === "ambiguous") process.exit(0);
      const voluntary = config.mode === "model-defers-disconnect";
      if (text.includes("步骤 one。")) writeFileSync("one.txt", voluntary ? "partial one\n" : "one\n");
      else if (text.includes("步骤 two。")) writeFileSync("two.txt", config.mode === "drop" || voluntary ? "partial\n" : "two\n");
      else throw new Error("unexpected task");
      if (voluntary || config.mode === "untrusted-marker")
      {
        const marker = `[quota-checkpoint:${params.clientUserMessageId}]`;
        active.items.push({ type: "agentMessage", phase: "final_answer", text: `已保存文件。\n${marker}` });
      }
      if (config.mode === "disconnect" || config.mode === "model-defers-disconnect") {
        const turn = { ...active, itemsView: "full", status: "completed", error: null };
        writeFileSync(historyPath, JSON.stringify([...history(), turn]));
        process.exit(0);
      }
      reply({ turn: { id: turnId, status: "inProgress" } });
      if (config.mode === "poll-race") {
        setTimeout(() => { if (active) complete("failed"); }, 1000).unref();
      } else if (config.mode === "network-limited" || config.mode === "passive-limit")
      {
        send({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex",
          rateLimitReachedType: "workspace_owner_usage_limit_reached" } } });
        if (config.mode === "passive-limit")
        {
          setTimeout(() =>
          {
            if (active) complete("completed");
          }, 450).unref();
        }
      } else if (config.mode === "network-active") {
        setTimeout(() => { if (active) complete("completed"); }, 450).unref();
      } else if (config.mode === "refresh-race")
      {
        setTimeout(() =>
        {
          if (active) complete("failed");
        }, 5000).unref();
      } else if (config.mode === "drop" || config.mode === "hold") {
        if (config.mode === "drop") {
          stickyLow = true;
          for (let n = 0; n < 2; n++) {
            send({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", primary: { usedPercent: 93 } } } });
          }
        }
      } else complete("completed");
      break;
    }
    case "turn/steer":
      if (params.expectedTurnId !== active?.id) throw new Error("wrong turn steer");
      reply({ turnId: active.id });
      if (config.mode === "hold") complete("interrupted");
      break;
    case "turn/interrupt":
      if (params.turnId !== active?.id) throw new Error("wrong turn interrupt");
      reply({});
      complete("interrupted");
      break;
    default:
      send({ id, error: { code: -32601, message: "unknown fixture method" } });
  }
}
