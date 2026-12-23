export interface LatencyStats {
  count: number;
  okCount: number;
  errorCount: number;
  errorRate: number;
  minMs: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

export function computeLatencyStats(
  durationsMs: readonly number[],
  statuses?: readonly (number | null)[],
): LatencyStats {
  const validDurations = durationsMs.filter((d) => Number.isFinite(d) && d >= 0);
  const count = statuses ? statuses.length : validDurations.length;

  let errorCount = 0;
  if (statuses) {
    for (const s of statuses) {
      if (s === null || s <= 0 || s >= 400) errorCount += 1;
    }
  }
  const okCount = Math.max(0, count - errorCount);
  const errorRate = count > 0 ? Number(((errorCount / count) * 100).toFixed(1)) : 0;

  if (validDurations.length === 0) {
    return {
      count,
      okCount,
      errorCount,
      errorRate,
      minMs: 0,
      avgMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      maxMs: 0,
    };
  }

  const sorted = [...validDurations].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);

  return {
    count,
    okCount,
    errorCount,
    errorRate,
    minMs: Math.round(sorted[0]),
    avgMs: Math.round(sum / sorted.length),
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: Math.round(sorted[sorted.length - 1]),
  };
}
