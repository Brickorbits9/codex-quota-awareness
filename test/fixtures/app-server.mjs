import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const scenario = process.argv[2];
const historyFile = "fixture-thread.json";
const thread = { id: "probe-thread" };
const turn = { id: "probe-turn", status: "completed", items: [{ type: "agentMessage", text: "QUOTA_PROBE_OK" }] };
const nowSeconds = Math.floor(Date.now() / 1000);
const bucket = {
  limitId: "codex",
  planType: "plus",
  primary: { usedPercent: 50, windowDurationMins: 300, resetsAt: nowSeconds + (scenario === "expired" ? -1 : 10_000) },
  secondary: { usedPercent: scenario === "low" ? 93 : 10, windowDurationMins: 10_080, resetsAt: nowSeconds + 400_000 },
};
const write = message => process.stdout.write(JSON.stringify(message) + "\n");
const notify = (method, params) => write({ method, params });
let initialized = false;
let history;
let reads = 0;

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const reply = result => write({ id, result });
  if (method === "initialized") {
    initialized = true;
    continue;
  }
  if (!initialized && method !== "initialize") throw new Error("Handshake was skipped");

  switch (method) {
    case "initialize":
      reply({ platformOs: process.platform });
      break;
    case "account/read":
      reply({ account: { type: "chatgpt", planType: "plus", email: "private@example.invalid" } });
      break;
    case "account/rateLimits/read": {
      if (scenario === "disconnect") process.exit(0);
      reads++;
      const allowed = scenario === "unknown" ? null : scenario !== "blocked" &&
        (scenario !== "blocked-after-thread" || reads === 1);
      reply({
        rateLimits: bucket,
        rateLimitsByLimitId: { codex: bucket },
        ordinaryUsageAllowed: allowed,
        accountId: "private-fixture-id",
      });
      if (reads === 1 && scenario === "watch") {
        notify("account/rateLimits/updated", { rateLimits: { limitId: "codex", primary: { ...bucket.primary, usedPercent: 51 } } });
      }
      break;
    }
    case "thread/start":
      if (["blocked", "low", "unknown", "watch", "expired"].includes(scenario) || params.ephemeral !== false ||
          params.sandbox !== "read-only" || params.approvalPolicy !== "never") throw new Error("Unexpected thread start");
      reply({ thread, model: params.model ?? "fixture-model" });
      break;
    case "turn/start":
      if (scenario === "blocked-after-thread" || params.threadId !== thread.id ||
          !params.input[0]?.text.includes("QUOTA_PROBE_OK")) throw new Error("Unexpected probe");
      history = { pid: process.pid, thread, turn };
      writeFileSync(historyFile, JSON.stringify(history));
      notify("turn/completed", { threadId: "unrelated-thread", turn });
      notify("turn/completed", { threadId: thread.id, turn: { ...turn, id: "different-turn" } });
      notify("turn/completed", { threadId: thread.id, turn });
      reply({ turn: { id: turn.id, status: "inProgress" } });
      notify("account/rateLimits/updated", { rateLimits: { limitId: "codex", primary: { ...bucket.primary, usedPercent: 51 } } });
      break;
    case "thread/resume":
      history = JSON.parse(readFileSync(historyFile, "utf8"));
      if (history.pid === process.pid || history.thread.id !== params.threadId || !params.excludeTurns) {
        throw new Error("Expected resume by ID in a new process");
      }
      reply({ thread: history.thread });
      break;
    case "thread/turns/list":
      if (params.itemsView !== "full" || params.threadId !== history.thread.id) throw new Error("Expected persisted items");
      reply({ data: [history.turn] });
      break;
    default:
      write({ id, error: { code: -32601, message: "Unsupported fixture request" } });
  }
}
