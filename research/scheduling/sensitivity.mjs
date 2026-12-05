import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { POLICIES } from "./policies.mjs";
import { simulate } from "./simulate.mjs";
import { CONFIG, makeWorld, random, regimes, workloadTypes } from "./worlds.mjs";

const [mode, output, ...extra] = process.argv.slice(2);
if (!["pilot", "evaluation"].includes(mode) || !output || extra.length)
{
  console.error("Usage: node research/scheduling/sensitivity.mjs pilot|evaluation NEW_OUTPUT_DIRECTORY");
  process.exit(2);
}

const firstSeed = mode === "pilot" ? 81631 : CONFIG.firstSeed;
const seedsPerCell = mode === "pilot" ? 4 : CONFIG.seedsPerCell;
const bootstrapSeed = 761037;
const bootstrapRepeats = 1000;
const automaticHandoff = { monitor: "boundary", checkpoint: "on-pause", resume: true };
const policies =
{
  adaptive: POLICIES.adaptive,
  fixedPoll: POLICIES.fixedPoll,
  automaticHandoff,
  manualHandoff: { ...automaticHandoff, manualRestartDelay: 6 },
};
const sweeps =
{
  reserve: [0, 3, 9, 12],
  pollEvery: [2, 10, 15],
  checkpointCost: [0, 2, 4],
};
const variants = [{ id: "default", overrides: {} }, ...Object.entries(sweeps).flatMap(([parameter, values]) =>
  values.map(value => ({ id: `${parameter}=${value}`, overrides: { [parameter]: value } })))];
const worlds = workloadTypes.flatMap((workload, workloadIndex) => regimes.flatMap((regime, regimeIndex) =>
  Array.from({ length: seedsPerCell }, (_, repeat) =>
    makeWorld(workload, regime, firstSeed + 1000 * workloadIndex + 100 * regimeIndex + repeat))));
assert.equal(new Set(worlds.map(world => world.seed)).size, worlds.length);

const groups = new Map();
const records = [];
const mean = values => values.reduce((total, value) => total + value, 0) / values.length;
const weighted = row => row.onTimeWeight / row.weight;
for (const { id, overrides } of variants)
{
  const config = { ...CONFIG, ...overrides };
  for (const [name, policy] of Object.entries(policies))
  {
    const rows = worlds.map(world =>
    {
      const run = simulate(world, policy, name, config);
      const { workload, regime, seed, weight, onTimeWeight, acceptedWeight, finish, hardQuota, otherCrash,
        checks, failedChecks, checkpointAttempts, checkpointWrites, checkpointBudget, resumeAttempts,
        resumed, replayBudget, used, usefulBudget, manualWait } = run;
      return { variant: id, policy: name, workload, regime, seed, weight, onTimeWeight, acceptedWeight, finish,
        hardQuota, otherCrash, checks, failedChecks, checkpointAttempts, checkpointWrites, checkpointBudget,
        resumeAttempts, resumed, replayBudget, used, usefulBudget, manualWait: manualWait ?? 0 };
    });
    groups.set(`${id}/${name}`, rows);
    for (const row of rows) records.push(row);
  }
}

function describe(key, rows)
{
  const [variant, policy] = key.split("/");
  return { variant, policy, worlds: rows.length, onTimeWeighted: mean(rows.map(weighted)),
    finalWeighted: mean(rows.map(row => row.acceptedWeight / row.weight)),
    completeRate: mean(rows.map(row => Number(row.finish !== null))),
    interruptionRunRate: mean(rows.map(row => Number(row.hardQuota > 0))),
    meanChecks: mean(rows.map(row => row.checks)),
    meanFailedChecks: mean(rows.map(row => row.failedChecks)),
    meanCheckpointBudget: mean(rows.map(row => row.checkpointBudget)),
    meanReplayBudget: mean(rows.map(row => row.replayBudget)),
    meanManualWait: mean(rows.map(row => row.manualWait)) };
}

function paired(left, right)
{
  const a = groups.get(left);
  const b = groups.get(right);
  const differences = a.map((row, index) =>
  {
    assert.equal(row.seed, b[index].seed);
    return weighted(row) - weighted(b[index]);
  });
  const rng = random(bootstrapSeed);
  const distribution = Array.from({ length: bootstrapRepeats }, () =>
  {
    let total = 0;
    for (let offset = 0; offset < differences.length; offset += seedsPerCell)
    {
      for (let repeat = 0; repeat < seedsPerCell; repeat++)
      {
        total += differences[offset + Math.floor(rng() * seedsPerCell)];
      }
    }
    return total / differences.length;
  }).sort((a, b) => a - b);
  return { left, right, pairs: differences.length, estimate: mean(differences), lower: distribution[24],
    upper: distribution[974], wins: differences.filter(value => value > 0).length,
    ties: differences.filter(value => value === 0).length, losses: differences.filter(value => value < 0).length };
}

const contrasts = variants.flatMap(({ id }) =>
[
  paired(`${id}/adaptive`, `${id}/fixedPoll`),
  paired(`${id}/automaticHandoff`, `${id}/manualHandoff`),
  ...(id === "default" ? [] : Object.keys(policies).map(name => paired(`${id}/${name}`, `default/${name}`))),
]);
const sources = Object.fromEntries(["sensitivity", "policies", "policy", "simulate", "worlds"].map(name =>
{
  const path = `./${name}.mjs`;
  return [path, createHash("sha256").update(readFileSync(new URL(path, import.meta.url))).digest("hex")];
}));
const revision = spawnSync("git", ["rev-parse", "--verify", "HEAD"],
  { cwd: new URL("../../", import.meta.url), encoding: "utf8", timeout: 5000 });
const gitCommit = revision.status === 0 ? revision.stdout.trim() : null;
const manifest = { schema: 1, source: "simulation", mode, exploratory: true, firstSeed, seedsPerCell, workloadTypes,
  regimes, worlds: worlds.length, runs: records.length, config: CONFIG, variants, policies, bootstrapSeed,
  bootstrapRepeats, gitCommit, node: process.version, platform: process.platform, architecture: process.arch, sources };
mkdirSync(output);
writeFileSync(join(output, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
writeFileSync(join(output, "runs.jsonl"), records.map(row => JSON.stringify(row)).join("\n") + "\n");
writeFileSync(join(output, "summary.json"), JSON.stringify({ sections: [...groups].map(([key, rows]) =>
  describe(key, rows)), contrasts }, null, 2) + "\n");
console.log(JSON.stringify({ mode, worlds: worlds.length, runs: records.length, output }));
