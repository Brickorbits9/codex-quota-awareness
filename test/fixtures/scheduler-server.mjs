import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const directory = process.argv[2];
const scenarioPath = join(directory, "settings.json");
const historyPath = join(directory, "history.json");
const events = join(directory, "calls.jsonl");
const thread = { id: "fixture-thread", status: { type: "idle" } };
const defaultModel = "fixture-model";
const send = message => process.stdout.write(JSON.stringify(message) + "\n");
const settings = () => JSON.parse(readFileSync(scenarioPath, "utf8"));
const history = () => existsSync(historyPath) ? JSON.parse(readFileSync(historyPath, "utf8")) : [];
let active;
let stickyLow = false;
let quotaReads = 0;
const reserveReached = 3;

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
  switch (method) {
    case "initialize":
      reply({ platformOs: process.platform });
      break;
    case "initialized":
      break;
    case "account/read":
      reply({ account: { type: "chatgpt", planType: "plus" }, userId: config.user ?? "original-user" });
      break;
    case "account/rateLimits/read": {
      if (config.mode === "network") {
        send({ id, error: { code: -32000, message: "upstream HTTP 503" } });
        break;
      }
      if (config.mode === "slow-budget") await delay(7250);
      const rateLimits = windows(stickyLow && config.mode === "drop" ? reserveReached : config.short, config.weekly, config.shortResetSeconds);
      quotaReads++;
      if ((config.mode === "poll-race" && active) || (config.mode === "dispatch-race" && quotaReads === 2)) {
        send({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", primary: { usedPercent: 100 - reserveReached } } } });
      }
      if (config.mode === "account-race" && quotaReads === 2) {
        send({ method: "account/updated", params: { authMode: null, planType: null, reason: null } });
      }
      reply({ rateLimits, rateLimitsByLimitId: { codex: rateLimits }, ordinaryUsageAllowed: true, accountId: "fixture-usage" });
      break;
    }
    case "thread/start":
      if (params.sandbox !== "workspace-write" || params.ephemeral !== false) throw new Error("unexpected thread options");
      reply({ thread, model: defaultModel });
      break;
    case "thread/resume":
      if (params.threadId !== thread.id) throw new Error("thread changed");
      reply({ thread, model: defaultModel });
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
      const voluntary = ["model-defers", "model-defers-disconnect"].includes(config.mode);
      if (text.includes("步骤 one。")) writeFileSync("one.txt", voluntary ? "partial one\n" : "one\n");
      else if (text.includes("步骤 two。")) writeFileSync("two.txt", config.mode === "drop" || voluntary ? "partial\n" : "two\n");
      else throw new Error("unexpected task");
      if (voluntary || config.mode === "commentary-marker")
      {
        const marker = text.match(/\[quota-checkpoint:[0-9a-f-]+\]/u)?.[0];
        if (!marker) throw new Error("missing quota checkpoint marker");
        const phase = config.mode === "commentary-marker" ? "commentary"
          : config.mode === "model-defers-disconnect" ? null : "final_answer";
        active.items.push({ type: "agentMessage", phase, text: `已保存文件。\n${marker}` });
      }
      if (config.mode === "disconnect" || config.mode === "model-defers-disconnect") {
        const turn = { ...active, itemsView: "full", status: "completed", error: null };
        writeFileSync(historyPath, JSON.stringify([...history(), turn]));
        process.exit(0);
      }
      reply({ turn: { id: turnId, status: "inProgress" } });
      if (config.mode === "poll-race") {
        setTimeout(() => { if (active) complete("failed"); }, 1000).unref();
      } else if (config.mode === "continue-in-short-band") {
        send({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", primary: { usedPercent: 89 } } } });
        setTimeout(() => { if (active) complete("completed"); }, 250).unref();
      } else if (config.mode === "drop" || config.mode === "hold") {
        if (config.mode === "drop") {
          stickyLow = true;
          for (let n = 0; n < 2; n++) {
            send({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", primary: { usedPercent: 100 - reserveReached } } } });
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
