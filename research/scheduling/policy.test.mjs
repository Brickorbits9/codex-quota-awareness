import assert from "node:assert/strict";
import { test } from "node:test";
import { adaptiveInterval, canReachBoundary, forecastRate, nextBoundary, observationRates } from "./policy.mjs";
import { POLICIES } from "./policies.mjs";
import { simulate } from "./simulate.mjs";
import { CONFIG, makeWorld } from "./worlds.mjs";

test("each budget window must fund the same safe boundary and fresh reset cuts rate history", () =>
{
  const windows = [{ left: 45, reset: 25 }, { left: 13, reset: 90 }];
  assert.equal(canReachBoundary(windows, 3, 2, 3, [1, 1], 3), false);
  assert.equal(canReachBoundary(windows, 0, 2, 3, [1, 1], 3), true);
  const previous = { at: 17, windows: [{ left: 40, reset: 18 }, { left: 26, reset: 90 }] };
  assert.deepEqual(observationRates({ at: 22, windows }, previous, 3), [0, 2]);
  assert.equal(forecastRate([5, 1, 2], 3), 5);
  assert.equal(forecastRate([5, 1, 2], 3, false), 3);
  assert.equal(nextBoundary(10, 4, 8), 10);
  assert.equal(adaptiveInterval(windows, 3, [1, 1], 6), 2);
});

test("periodic snapshots retain verified partial work after an induced runtime failure", () =>
{
  const quiet = Array.from({ length: CONFIG.horizon + 1 }, () => [0, 0]);
  const crashes = quiet.map((_, clock) => clock === 5);
  const world = {
    workload: "coding", regime: "observation-failure", seed: 42,
    windows: [{ initial: 100, capacity: 100, period: 50 }, { initial: 100, capacity: 100, period: 80 }],
    jobs: [{ id: 0, requires: [], effort: 1, length: 9, weight: 1, stride: 3, rate: 1 }],
    drops: quiet, failedReads: quiet.map(() => false), writeFaults: quiet.map(() => false), crashes,
  };
  const blind = simulate(world, POLICIES.blind, "blind");
  const periodic = simulate(world, POLICIES.periodicSave, "periodicSave");
  assert.equal(blind.otherCrash, 1);
  assert.equal(periodic.otherCrash, 1);
  assert.equal(blind.resumed, 0);
  assert.equal(periodic.resumed, 1);
  assert(periodic.replayBudget < blind.replayBudget);

  const manual = simulate(world, { ...POLICIES.periodicSave, manualRestartDelay: 6 }, "manual");
  assert.equal(manual.events.find(event => event.event === "manual-handoff")?.readyAt, 11);
  assert.equal(manual.events.filter(event => event.event === "start")[1].at, 11);
  assert.equal(manual.resumed, periodic.resumed);
  assert.equal(manual.replayBudget, periodic.replayBudget);
  assert.equal(manual.manualWait, 5);

  const costly = simulate(world, POLICIES.periodicSave, "costly", { ...CONFIG, checkpointCost: 4 });
  assert.equal(costly.checkpointWrites, periodic.checkpointWrites);
  assert.equal(costly.checkpointBudget, periodic.checkpointBudget * 4);
});

test("a paired world is deterministic and monitoring is charged time", () =>
{
  const world = makeWorld("software", "compound", 432);
  assert.deepEqual(world, makeWorld("software", "compound", 432));
  const row = simulate(world, POLICIES.adaptive, "adaptive");
  assert.deepEqual(row, simulate(world, POLICIES.adaptive, "adaptive"));
  assert.equal(row.checks, row.checkTime);
  assert.equal(simulate(world, POLICIES.blind, "blind").checks, 0);
});
