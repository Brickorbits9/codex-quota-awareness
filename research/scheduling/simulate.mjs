import assert from "node:assert/strict";
import { adaptiveInterval, canReachBoundary, chooseJob, forecastRate, nextBoundary, observationRates } from "./policy.mjs";
import { CONFIG } from "./worlds.mjs";

export function simulate(world, policy, name, config = CONFIG)
{
  const { deadline, horizon, checkpointCost, resumeCost, reserve, fixedThreshold, pollEvery, checkpointEvery } = config;
  const { jobs, windows, drops, failedReads, crashes, writeFaults } = world;
  const balance = windows.map(window => window.initial);
  const horizonCapacity = windows.map(window => window.initial + Math.floor((horizon - 1) / window.period) * window.capacity);
  const history = [[], [], [], []];
  const accepted = new Map();
  const attempts = new Map();
  const saved = new Map();
  const maxWorked = new Map();
  const events = [];
  const eventsAt = (at, event, details = {}) => events.push({ at, event, ...details });
  const counts = { checks: 0, failedChecks: 0, checkTime: 0, checkpointAttempts: 0, checkpointWrites: 0,
    checkpointBudget: 0, resumeAttempts: 0, resumed: 0, reconstructedBudget: 0, replayBudget: 0,
    usefulBudget: 0, used: 0, hardQuota: 0, otherCrash: 0, lostProgress: 0, voluntaryPauses: 0,
    wrongPauses: 0, observablePauseVerdicts: 0, wait: 0, refreshIdle: 0, observedRefreshWaits: 0,
    unfundedDispatches: 0, uninterruptedAccepted: 0 };
  let active;
  let observation;
  let drains = [0, 0];
  let nextCheck = 0;
  let finish = null;
  let lastReset = null;
  let postWait = false;
  let handoffReadyAt = 0;
  let manualWait = 0;

  function consume(amount)
  {
    for (let index = 0; index < balance.length; index++) balance[index] -= amount;
    counts.used += amount;
  }

  function isFunded(amount)
  {
    return balance.every(left => left >= amount);
  }

  function dropActive(clock, reason)
  {
    if (active)
    {
      counts.lostProgress += Math.max(0, active.progress - (policy.resume ? saved.get(active.job.id) ?? 0 : 0));
      eventsAt(clock, reason, { job: active.job.id, progress: active.progress });
      if (policy.manualRestartDelay)
      {
        handoffReadyAt = clock + policy.manualRestartDelay;
        eventsAt(clock, "manual-handoff", { readyAt: handoffReadyAt, reason });
      }
      active = undefined;
    }
  }

  function predicted(job)
  {
    return forecastRate(history[job.effort], job.effort, policy.predict);
  }

  function canFund(job, from, clock)
  {
    if (!observation) return true;
    const length = nextBoundary(job.length, job.stride, from) - from;
    const needsSnapshot = from + length < job.length;
    const resume = !active && attempts.has(job.id) ? resumeCost : 0;
    return canReachBoundary(observation.windows, clock - observation.at, length, predicted(job),
      policy.predict ? drains : [0, 0], reserve + counts.used - observation.used + resume + (needsSnapshot ? checkpointCost : 0));
  }

  function assessPause(clock, record)
  {
    const units = nextBoundary(record.job.length, record.job.stride, record.progress) - record.progress;
    let feasible = true;
    if (clock + units > horizon) return;
    const projected = [...balance];
    for (let i = 0; i < units; i++)
    {
      for (let w = 0; w < windows.length; w++)
      {
        const tick = clock + i;
        if (i > 0 && tick % windows[w].period === 0) projected[w] = windows[w].capacity;
        if (i > 0) projected[w] = Math.max(0, projected[w] - drops[tick][w]);
        projected[w] -= record.job.rate;
        feasible &&= projected[w] >= 0;
      }
      feasible &&= !crashes[clock + i];
    }
    counts.observablePauseVerdicts++;
    if (feasible) counts.wrongPauses++;
  }

  for (let clock = 0; clock < horizon; clock++)
  {
    for (let w = 0; w < windows.length; w++)
    {
      const window = windows[w];
      if (clock > 0 && clock % window.period === 0)
      {
        balance[w] = window.capacity;
        if (postWait) lastReset ??= clock;
        eventsAt(clock, "reset", { window: w, left: balance[w] });
      }
      const drain = Math.min(balance[w], drops[clock][w]);
      balance[w] -= drain;
    }
    if (crashes[clock] && active)
    {
      counts.otherCrash++;
      dropActive(clock, "injected-crash");
      continue;
    }

    const reachedBoundary = !active || active.progress % active.job.stride === 0;
    if (policy.monitor && clock >= nextCheck && (policy.monitor !== "boundary" || reachedBoundary))
    {
      counts.checks++;
      counts.checkTime++;
      if (!failedReads[clock])
      {
        const current = { at: clock, used: counts.used, windows: windows.map((window, index) =>
          ({ left: balance[index], reset: clock + window.period - clock % window.period })) };
        drains = observationRates(current, observation, observation ? counts.used - observation.used : 0);
        observation = current;
        const rate = active ? predicted(active.job) : 3;
        nextCheck = clock + (policy.monitor === "adaptive" ? adaptiveInterval(current.windows, rate, drains, reserve) : policy.monitor === "boundary" ? 2 : pollEvery);
        eventsAt(clock, "read", { balance: [...balance], drains, nextCheck });
      }
      else
      {
        counts.failedChecks++;
        observation = undefined;
        drains = [0, 0];
        nextCheck = clock + pollEvery;
        eventsAt(clock, "read-failed");
      }
      continue;
    }

    const threshold = policy.schedule ? reserve : fixedThreshold;
    const atThreshold = observation && observation.windows.some(window =>
      window.left - (counts.used - observation.used) <= threshold);
    const boundary = active && active.progress % active.job.stride === 0;
    const atRisk = active && (atThreshold || (boundary && policy.schedule && !canFund(active.job, active.progress, clock)));

    if (active && (atRisk || active.saving))
    {
      if (atRisk)
      {
        assessPause(clock, active);
        counts.voluntaryPauses++;
      }
      const freshProgress = active.progress > (saved.get(active.job.id) ?? 0);
      const shouldWrite = active.progress > 0 && freshProgress && policy.checkpoint &&
        boundary;
      if (shouldWrite)
      {
        counts.checkpointAttempts++;
        if (isFunded(checkpointCost))
        {
          consume(checkpointCost);
          counts.checkpointBudget += checkpointCost;
          if (!writeFaults[clock])
          {
            saved.set(active.job.id, active.progress);
            counts.checkpointWrites++;
            eventsAt(clock, "checkpoint", { job: active.job.id, progress: active.progress });
          }
          else eventsAt(clock, "checkpoint-failed", { job: active.job.id });
        }
        else eventsAt(clock, "checkpoint-unfunded", { job: active.job.id });
      }
      if (atRisk)
      {
        dropActive(clock, "pause");
        postWait = true;
      }
      else
      {
        active.saving = false;
        active.nextSaveProgress = active.progress + checkpointEvery;
      }
      continue;
    }

    if (!active)
    {
      if (clock < handoffReadyAt)
      {
        manualWait++;
        counts.wait++;
        postWait = true;
        continue;
      }
      const ready = jobs.filter(job => !accepted.has(job.id) && job.requires.every(dependency => accepted.has(dependency)));
      const affordable = job => canFund(job, policy.resume ? saved.get(job.id) ?? 0 : 0, clock);
      const chosen = atThreshold ? undefined : (policy.schedule
        ? (policy.rank === false ? ready.find(affordable) : chooseJob(ready, affordable))
        : ready[0]);
      if (!chosen)
      {
        counts.wait++;
        postWait = true;
        continue;
      }
      const amount = attempts.get(chosen.id) ?? 0;
      if (!isFunded(amount ? resumeCost : chosen.rate))
      {
        counts.wait++;
        postWait = true;
        counts.unfundedDispatches++;
        eventsAt(clock, "unfunded-dispatch", { job: chosen.id });
        continue;
      }
      const progress = policy.resume ? saved.get(chosen.id) ?? 0 : 0;
      active = { job: chosen, progress, saving: false, nextSaveProgress: progress + checkpointEvery };
      attempts.set(chosen.id, amount + 1);
      if (lastReset !== null)
      {
        counts.refreshIdle += clock - lastReset;
        counts.observedRefreshWaits++;
        lastReset = null;
      }
      postWait = false;
      eventsAt(clock, "start", { job: chosen.id, progress, previousAttempts: amount });
      if (amount > 0)
      {
        counts.resumeAttempts++;
        consume(resumeCost);
        if (progress > 0) counts.resumed++;
        else counts.reconstructedBudget += resumeCost;
        continue;
      }
    }

    const { job, progress } = active;
    if (!isFunded(job.rate))
    {
      counts.hardQuota++;
      dropActive(clock, "quota-interruption");
      postWait = true;
      continue;
    }
    consume(job.rate);
    if (progress < (maxWorked.get(job.id) ?? 0)) counts.replayBudget += job.rate;
    maxWorked.set(job.id, Math.max(progress + 1, maxWorked.get(job.id) ?? 0));
    active.progress++;
    if (active.progress === job.length)
    {
      counts.usefulBudget += job.length * job.rate;
      if (attempts.get(job.id) === 1) counts.uninterruptedAccepted++;
      history[job.effort].push(job.rate);
      accepted.set(job.id, clock + 1);
      eventsAt(clock + 1, "accepted", { job: job.id, weight: job.weight });
      active = undefined;
      if (accepted.size === jobs.length)
      {
        finish = clock + 1;
        break;
      }
    }
    else if (policy.checkpoint === "periodic" && active.progress >= active.nextSaveProgress && active.progress % job.stride === 0)
    {
      active.saving = true;
    }
  }

  const weight = jobs.reduce((sum, job) => sum + job.weight, 0);
  const acceptedWeight = jobs.reduce((sum, job) => sum + (accepted.has(job.id) ? job.weight : 0), 0);
  const onTimeWeight = jobs.reduce((sum, job) => sum + ((accepted.get(job.id) ?? Infinity) <= deadline ? job.weight : 0), 0);
  assert(onTimeWeight <= acceptedWeight && acceptedWeight <= weight);
  assert(counts.checkpointWrites <= counts.checkpointAttempts && counts.resumed <= counts.resumeAttempts);
  assert(balance.every(left => left >= 0) && counts.usefulBudget <= counts.used);
  return { workload: world.workload, regime: world.regime, seed: world.seed, policy: name, weight, onTimeWeight,
    acceptedWeight, jobs: jobs.length, accepted: accepted.size, horizonCapacity, finish,
    censoredRefreshWaits: Number(lastReset !== null), ...counts, ...(policy.manualRestartDelay ? { manualWait } : {}), events };
}
