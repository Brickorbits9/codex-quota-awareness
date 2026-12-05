import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG, makeWorld, random, regimes, workloadTypes } from "./worlds.mjs";
import { simulate } from "./simulate.mjs";
import { POLICIES } from "./policies.mjs";

const [mode, output] = process.argv.slice(2);
if (!["pilot", "evaluation"].includes(mode) || !output)
{
  console.error("Usage: node research/scheduling/evaluate.mjs pilot|evaluation OUTPUT_DIRECTORY");
  process.exit(2);
}

const names = Object.keys(POLICIES);
const seedCount = mode === "pilot" ? 4 : CONFIG.seedsPerCell;
const firstSeed = mode === "pilot" ? 81631 : CONFIG.firstSeed;
const worlds = [];
for (const [workloadIndex, workload] of workloadTypes.entries())
{
  for (const [regimeIndex, regime] of regimes.entries())
  {
    for (let repeat = 0; repeat < seedCount; repeat++)
    {
      worlds.push(makeWorld(workload, regime, firstSeed + 1000 * workloadIndex + 100 * regimeIndex + repeat));
    }
  }
}
assert.equal(new Set(worlds.map(world => world.seed)).size, worlds.length);

const mean = values => values.reduce((total, value) => total + value, 0) / values.length;
const ratio = (num, den) => den ? num / den : null;
const sum = (rows, metric) => rows.reduce((total, row) => total + row[metric], 0);
const primary = row => row.onTimeWeight / row.weight;
const bucket = new Map();
const records = [];
for (const world of worlds)
{
  const paired = names.map(name => simulate(world, POLICIES[name], name));
  for (const row of paired) records.push(row);
  const stratum = `${world.workload}/${world.regime}`;
  if (!bucket.has(stratum)) bucket.set(stratum, []);
  bucket.get(stratum).push(paired);
}

function describe(rows)
{
  const count = rows.length;
  return {
    count,
    onTimeWeighted: mean(rows.map(primary)),
    finalWeighted: mean(rows.map(row => row.acceptedWeight / row.weight)),
    completeRate: rows.filter(row => row.finish !== null).length / count,
    meanUsefulShare: mean(rows.map(row => ratio(row.usefulBudget, row.used) ?? 0)),
    meanQuotaUsedShort: mean(rows.map(row => row.used / row.horizonCapacity[0])),
    meanQuotaUsedLong: mean(rows.map(row => row.used / row.horizonCapacity[1])),
    hardQuota: sum(rows, "hardQuota"),
    unfundedDispatches: sum(rows, "unfundedDispatches"),
    hardQuotaRunRate: rows.filter(row => row.hardQuota).length / count,
    otherCrash: sum(rows, "otherCrash"),
    checks: sum(rows, "checks"),
    failedChecks: sum(rows, "failedChecks"),
    checkpointAttempts: sum(rows, "checkpointAttempts"),
    checkpointRate: ratio(sum(rows, "checkpointWrites"), sum(rows, "checkpointAttempts")),
    checkpointBudget: sum(rows, "checkpointBudget"),
    resumeAttempts: sum(rows, "resumeAttempts"),
    resumeFromCheckpointRate: ratio(sum(rows, "resumed"), sum(rows, "resumeAttempts")),
    meanReplayBudget: sum(rows, "replayBudget") / count,
    meanReconstructedBudget: sum(rows, "reconstructedBudget") / count,
    meanRefreshIdlePerObservedWait: ratio(sum(rows, "refreshIdle"), sum(rows, "observedRefreshWaits")),
    observedRefreshWaits: sum(rows, "observedRefreshWaits"),
    censoredRefreshWaits: sum(rows, "censoredRefreshWaits"),
    voluntaryPauses: sum(rows, "voluntaryPauses"),
    assessablePauses: sum(rows, "observablePauseVerdicts"),
    falsePauseRate: ratio(sum(rows, "wrongPauses"), sum(rows, "observablePauseVerdicts")),
    uninterruptedShare: ratio(sum(rows, "uninterruptedAccepted"), sum(rows, "jobs")),
  };
}

const report = ["all", ...regimes, ...workloadTypes].flatMap(group => names.map(policy =>
{
  const rows = records.filter(row => row.policy === policy &&
    (group === "all" || row.regime === group || row.workload === group));
  return { group, policy, ...describe(rows) };
}));

function contrasts()
{
  const rng = random(366119);
  return ["all", ...regimes].flatMap(group =>
  {
    const pairs = [...bucket.entries()].filter(([key]) => group === "all" || key.endsWith("/" + group))
      .map(([, rows]) => rows);
    return names.filter(name => name !== "adaptive").map(comparator =>
    {
      const differences = pairs.map(rows => rows.map(paired =>
        primary(paired[names.indexOf("adaptive")]) - primary(paired[names.indexOf(comparator)])));
      const raw = differences.flat();
      const bootstrap = Array.from({ length: 2000 }, () => mean(differences.map(stratum =>
        mean(stratum.map(() => stratum[Math.floor(rng() * stratum.length)]))))).sort((a, b) => a - b);
      return { group, comparator, estimate: mean(raw), lower: bootstrap[49], upper: bootstrap[1949], pairs: raw.length,
        wins: raw.filter(value => value > 0).length, ties: raw.filter(value => value === 0).length,
        losses: raw.filter(value => value < 0).length };
    });
  });
}

const sources = ["evaluate", "policy", "policies", "simulate", "worlds"].map(name =>
{
  const path = `./${name}.mjs`;
  return [path, createHash("sha256").update(readFileSync(new URL(path, import.meta.url))).digest("hex")];
});
const config = { mode, worldCount: worlds.length, runCount: records.length, node: process.version,
  platform: process.platform, architecture: process.arch, seedCount, firstSeed, config: CONFIG, policies: POLICIES,
  sources: Object.fromEntries(sources) };
mkdirSync(output, { recursive: true });
writeFileSync(join(output, "manifest.json"), JSON.stringify(config, null, 2) + "\n");
writeFileSync(join(output, "worlds.jsonl"), worlds.map(world => JSON.stringify(world)).join("\n") + "\n");
writeFileSync(join(output, "runs.jsonl"), records.map(row => JSON.stringify(row)).join("\n") + "\n");
writeFileSync(join(output, "summary.json"), JSON.stringify({ sections: report, contrasts: contrasts() }, null, 2) + "\n");
console.log(JSON.stringify({ mode, worlds: worlds.length, runs: records.length, output }));
