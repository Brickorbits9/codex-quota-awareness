import assert from "node:assert/strict";
import { budgetFor, chooseStep, shouldCloseForQuota } from "../src/budget.ts";

const cutoff = 28;
const horizon = 96;
const epoch = Date.UTC(2026, 11, 1);
const windowsMinutes = [300, 10080];

function stage(id, cost, duration, dependsOn = []) {
  return { id, cost, duration, dependsOn, priority: 10 - Number(id) };
}

const workloads = Array.from({ length: 4 }, (_, index) => ({
  chain: [stage("1", "low", 2 + index), stage("2", "high", 7 + 2 * index, ["1"]), stage("3", "low", 2, ["2"])],
  fork: [stage("1", "low", 2), stage("2", "medium", 4 + 2 * index, ["1"]), stage("3", "low", 2 + index, ["1"]),
    stage("4", "medium", 5 + index, ["2", "3"])],
  pipeline: [stage("1", "medium", 4 + index), stage("2", "low", 2, ["1"]), stage("3", "high", 6 + index, ["2"]),
    stage("4", "low", 3, ["2"]), stage("5", "low", 2, ["3", "4"])],
})).flatMap((shapes, index) => Object.entries(shapes).map(([shape, steps]) => ({ id: `${shape}-${index + 1}`, steps })));

const onsets = [2, 5, 8, 11];
const traces = [
  ...[65, 75, 85, 95].map(balance => ({ id: `normal-${balance}`, regime: "steady", shortStart: balance, weeklyStart: balance })),
  ...onsets.flatMap(drop => [2, 4].map(drain => ({ id: `short-${drop}-${drain}`, regime: "short", drop,
    drain, shortStart: 75, weeklyStart: 85, shortReset: drop + 12 }))),
  ...onsets.map(drop => ({ id: `overlap-${drop}`, regime: "overlap", drop, drain: 3, shortStart: 75,
    weeklyStart: 85, shortReset: drop + 10, weeklyBlock: drop + 8, weeklyReset: drop + 14 })),
];
const cliffTraces = onsets.map(drop => ({ id: `cliff-${drop}`, regime: "cliff", drop, drain: 2, shortStart: 75,
  weeklyStart: 85, shortReset: drop + 10, weeklyBlock: drop + 1, weeklyReset: drop + 14 }));

const policies = [
  { id: "A", quotaAware: false, checkpoint: false },
  { id: "B", quotaAware: false, checkpoint: true },
  { id: "C", quotaAware: true, checkpoint: true, shortQuotaGraceSeconds: 0 },
  { id: "D", quotaAware: true, checkpoint: true, shortQuotaGraceSeconds: 2 },
  { id: "D1", quotaAware: true, checkpoint: true, shortQuotaGraceSeconds: 1 },
  { id: "D4", quotaAware: true, checkpoint: true, shortQuotaGraceSeconds: 4 },
];

const pilotWorkloads = [
  { id: "T1", steps: [stage("1", "low", 2), stage("2", "medium", 7, ["1"]), stage("3", "low", 2, ["1"])] },
  { id: "T2", steps: [stage("1", "low", 3), stage("2", "high", 10, ["1"]), stage("3", "low", 3, ["1", "2"])] },
  { id: "T3", steps: [stage("1", "low", 2), stage("2", "medium", 8, ["1"]), stage("3", "low", 3, ["1"])] },
];
const pilotTraces = [
  ...[[85, 85], [70, 80], [60, 65]].map(([shortStart, weeklyStart], index) =>
    ({ id: `S${index + 1}`, regime: "steady", shortStart, weeklyStart })),
  ...[3, 6, 9].map((drop, index) => ({ id: `D${index + 1}`, regime: "tight", drop, drain: 4,
    shortStart: 75, weeklyStart: 85, shortReset: drop + 10,
    ...(index === 2 ? { weeklyBlock: 19, weeklyReset: 22 } : {}) })),
];

function quotaAt(trace, clock, used) {
  const since = start => used.filter(tick => tick >= start).length;
  let short = trace.shortStart - used.length;
  let weekly = trace.weeklyStart - used.length;
  if (trace.drop !== undefined && clock >= trace.drop) {
    short = clock < trace.shortReset
      ? 18 - trace.drain * (clock - trace.drop) - since(trace.drop)
      : 75 - since(trace.shortReset);
  }
  if (trace.weeklyBlock !== undefined && clock >= trace.weeklyBlock) {
    weekly = clock < trace.weeklyReset ? 0 : 85 - since(trace.weeklyReset);
  }
  return { short: Math.max(0, short), weekly: Math.max(0, weekly) };
}

function policyBudget(trace, clock, quota) {
  const now = epoch + clock * 1000;
  const window = (duration, remaining, reset) => ({
    windowDurationMins: duration, remainingPercent: remaining,
    resetsAt: new Date(epoch + (reset > clock ? reset : horizon + 10) * 1000).toISOString(),
  });
  return budgetFor({
    observedAt: new Date(now).toISOString(), ordinaryUsageAllowed: true,
    buckets: [{ limitId: "codex", primary: window(300, quota.short, trace.shortReset),
      secondary: window(10080, quota.weekly, trace.weeklyReset) }],
  }, { windowsMinutes }, null, now);
}

function run(workload, trace, policy, deadline = cutoff) {
  const accepted = new Map();
  const persisted = new Map();
  const checkpoints = new Map();
  const attempted = new Set();
  const used = [];
  const events = [];
  let active;
  let paused;
  let lost = 0;
  let restarts = 0;
  let hardInterrupts = 0;
  let earlyClosures = 0;
  let finished = null;
  const log = (clock, name, id, progress, quota) => events.push({ clock, name, id, progress, ...quota });

  for (let clock = 0; clock < horizon; clock++) {
    const quota = quotaAt(trace, clock, used);
    const hard = quota.short === 0 || quota.weekly === 0;
    const budget = policyBudget(trace, clock, quota);

    if (hard) {
      if (active) {
        const saved = persisted.get(active.step.id) ?? 0;
        lost += active.progress - saved;
        hardInterrupts++;
        paused = active.step.id;
        if (policy.checkpoint) checkpoints.set(paused, saved);
        log(clock, "hard-interrupt", paused, active.progress, quota);
        active = undefined;
      }
      continue;
    }

    if (!active) {
      const step = policy.quotaAware
        ? chooseStep(workload, [...accepted.keys()], budget, paused)
        : workload.steps.find(s => (!paused || s.id === paused) && !accepted.has(s.id) && s.dependsOn.every(d => accepted.has(d)));
      if (!step) continue;
      const progress = checkpoints.get(step.id) ?? persisted.get(step.id) ?? 0;
      if (attempted.has(step.id)) restarts++;
      attempted.add(step.id);
      active = { step, progress, firstShort: undefined };
      paused = undefined;
      log(clock, "start", step.id, progress, quota);
    }

    const { step } = active;
    if (budget.band === "short") active.firstShort ??= clock;
    const closing = policy.quotaAware && !policy.noActiveClosure && shouldCloseForQuota(budget,
      { cost: step.cost, shortQuotaGraceSeconds: policy.shortQuotaGraceSeconds },
      clock * 1000, (active.firstShort ?? clock) * 1000);
    if (closing) earlyClosures++;

    // The replay models a one-unit close operation, independent of optional pre-close grace.
    used.push(clock);
    const next = clock + 1;
    const nextQuota = quotaAt(trace, next, used);
    active.progress++;
    if (active.progress === step.duration) {
      assert(step.dependsOn.every(id => accepted.has(id)));
      assert(!accepted.has(step.id));
      accepted.set(step.id, next);
      persisted.set(step.id, active.progress);
      if (policy.checkpoint) checkpoints.set(step.id, active.progress);
      log(next, "accepted", step.id, active.progress, nextQuota);
      active = undefined;
      if (accepted.size === workload.steps.length) {
        finished = next;
        break;
      }
    } else if (closing) {
      persisted.set(step.id, active.progress);
      checkpoints.set(step.id, active.progress);
      paused = step.id;
      log(next, "checkpoint", paused, active.progress, nextQuota);
      active = undefined;
    } else if (active.progress % 3 === 0) {
      persisted.set(step.id, active.progress);
      // On later interruption, both baselines can recover this same file progress.
    }
  }
  const onTime = [...accepted.values()].filter(clock => clock <= deadline).length;
  return { task: workload.id, trace: trace.id, regime: trace.regime, policy: policy.id, steps: workload.steps.length,
    onTime, complete: accepted.size, finish: finished, lost, restarts, hardInterrupts, earlyClosures, compute: used.length, events };
}

function aggregate(rows) {
  const fields = ["steps", "onTime", "complete", "lost", "restarts", "hardInterrupts", "earlyClosures", "compute"];
  const sums = Object.fromEntries(fields.map(field => [field, rows.reduce((sum, row) => sum + row[field], 0)]));
  const completed = rows.filter(row => row.finish !== null);
  return { runs: rows.length, ...sums, finished: completed.length,
    meanFinish: completed.length ? completed.reduce((sum, row) => sum + row.finish, 0) / completed.length : null };
}

const records = workloads.flatMap(workload => [...traces, ...cliffTraces].flatMap(trace =>
  policies.map(policy => run(workload, trace, policy))));
assert.equal(records.length, 1440);
assert(records.every(row => row.onTime <= row.complete && row.complete <= row.steps && row.compute <= (row.finish ?? horizon)));
const regimes = ["steady", "short", "overlap", "all", "cliff"];
const inRegime = (row, regime) => regime === "all" ? row.regime !== "cliff" : row.regime === regime;
const summary = regimes.flatMap(regime => policies.map(({ id }) => ({
  regime, policy: id, ...aggregate(records.filter(row => row.policy === id && inRegime(row, regime))),
})));
const pairs = new Map(records.map(row => [`${row.task}/${row.trace}/${row.policy}`, row]));
const paired = regimes.map(regime => {
  const d = records.filter(row => row.policy === "D" && inRegime(row, regime));
  const differences = d.map(row => row.onTime - pairs.get(`${row.task}/${row.trace}/C`).onTime);
  return { regime, more: differences.filter(value => value > 0).length,
    less: differences.filter(value => value < 0).length, equal: differences.filter(value => value === 0).length };
});
function pilot() {
  const baseline = policies.slice(0, 3);
  const diagnostic = { ...baseline[2], id: "C0", noActiveClosure: true };
  const records = pilotWorkloads.flatMap(workload => pilotTraces.flatMap(trace =>
    baseline.map(policy => run(workload, trace, policy, 24))));
  const summary = ["steady", "tight"].flatMap(regime => baseline.map(({ id }) => ({
    regime, policy: id, ...aggregate(records.filter(row => row.regime === regime && row.policy === id)),
  })));
  const debug = pilotTraces.filter(trace => trace.regime === "tight").map(trace =>
    run(pilotWorkloads[1], trace, diagnostic, 24));
  return { cutoff: 24, horizon, workloads: pilotWorkloads, traces: pilotTraces, policies: baseline, summary, records, debug };
}

const result = process.argv.includes("--pilot") ? pilot() : { cutoff, horizon, workloads, traces, cliffTraces, policies, summary, paired, records };
if (!process.argv.includes("--events")) delete result.records;
console.log(JSON.stringify(result, null, 2));
