const candidate = { monitor: "adaptive", schedule: true, predict: true,
  checkpoint: "on-pause", resume: true };

export const POLICIES = Object.freeze({
  blind: {},
  threshold: { monitor: "boundary" },
  fixedPoll: { monitor: "fixed", schedule: true, checkpoint: "on-pause", resume: true },
  periodicSave: { checkpoint: "periodic", resume: true },
  adaptive: candidate,
  noPrediction: { ...candidate, predict: false },
  noScheduling: { ...candidate, rank: false },
  noCheckpoint: { ...candidate, checkpoint: undefined },
  noResume: { ...candidate, resume: false },
  noAdaptivePoll: { ...candidate, monitor: "fixed" },
});
