export const CONFIG = Object.freeze({
  schema: 1,
  horizon: 144,
  deadline: 84,
  seedsPerCell: 48,
  firstSeed: 87631,
  reserve: 6,
  fixedThreshold: 12,
  pollEvery: 5,
  checkpointEvery: 3,
  checkpointCost: 1,
  resumeCost: 1,
});

export const workloadTypes = ["coding", "software", "document", "analysis", "tools"];
export const regimes = ["steady", "short-shock", "weekly-cliff", "observation-failure", "compound"];
const dependencies = [
  [[], [0], [0], [1, 2]],
  [[], [], [0], [0, 1], [1], [2, 3, 4], [5]],
  [[], [0], [0], [0], [1, 2, 3]],
  [[], [], [0, 1], [2], [2], [3, 4]],
  [[], [0], [1], [2], [3], [4]],
];

export function random(seed)
{
  let state = seed >>> 0;
  return () =>
  {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

export function makeWorld(workload, regime, seed)
{
  const rng = random(seed);
  const between = (low, high) => low + Math.floor(rng() * (high - low + 1));
  const kind = workloadTypes.indexOf(workload);
  const index = regimes.indexOf(regime);
  const jobs = dependencies[kind].map((requires, id) =>
  {
    const effort = between(1, 3);
    return { id, requires, effort, length: between(4, 11), weight: between(1, 3),
      stride: between(2, 4), rate: Math.max(1, effort + between(-1, 2)) };
  });
  const windows = [
    { initial: between(30, 52), capacity: between(60, 79), period: between(25, 36) },
    { initial: between(62, 106), capacity: between(117, 160), period: between(64, 91) },
  ];
  const onset = between(8, 26);
  const drops = Array.from({ length: CONFIG.horizon + 1 }, (_, clock) =>
  {
    const background = between(0, 3) === 3 ? [between(0, 2), between(0, 1)] : [0, 0];
    if ((index === 1 || index === 4) && clock >= onset && clock < onset + 8) background[0] += between(3, 8);
    if ((index === 2 || index === 4) && clock === onset + 3) background[1] += between(47, 95);
    return background;
  });
  const failedReads = drops.map((_, clock) => (index === 3 || index === 4) && (clock % 29 < 8 || rng() < 0.12));
  const crashes = drops.map((_, clock) => (index === 3 || index === 4) && clock > 0 && rng() < 0.025);
  const writeFaults = drops.map(() => (index === 3 || index === 4) && rng() < 0.08);
  return { workload, regime, seed, jobs, windows, drops, failedReads, crashes, writeFaults };
}
