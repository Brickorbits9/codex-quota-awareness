export function forecastRate(history, estimate, correction = true)
{
  if (!correction || history.length === 0) return estimate;
  const sorted = [...history].sort((a, b) => a - b);
  return Math.max(estimate, sorted[Math.ceil(0.9 * sorted.length) - 1]);
}

export function boundedHeadroom(window, elapsed, units, rate, externalRate, reserve)
{
  return window.left - reserve - (elapsed + units) * externalRate - units * rate;
}

export function observationRates(observation, previous, ownDelta)
{
  return observation.windows.map((window, index) =>
  {
    const old = previous?.windows[index];
    if (!old || old.reset !== window.reset || previous.at >= observation.at) return 0;
    return Math.max(0, (old.left - window.left - ownDelta) / (observation.at - previous.at));
  });
}

export function canReachBoundary(windows, elapsed, units, rate, drains, reserve)
{
  return windows.every((window, index) =>
    boundedHeadroom(window, elapsed, units, rate, drains[index], reserve) >= 0);
}

export function adaptiveInterval(windows, rate, drains, reserve, minimum = 2, maximum = 9)
{
  const slack = Math.min(...windows.map((window, index) =>
  {
    const projectedRate = rate + drains[index];
    return projectedRate > 0 ? (window.left - reserve) / projectedRate : Infinity;
  }));
  return Math.max(minimum, Math.min(maximum, Math.floor(slack / 2)));
}

export function chooseJob(jobs, affordable)
{
  return [...jobs].sort((a, b) => b.weight - a.weight || a.id - b.id).find(affordable);
}

export function nextBoundary(length, stride, progress)
{
  return Math.min(length, (Math.floor(progress / stride) + 1) * stride);
}
