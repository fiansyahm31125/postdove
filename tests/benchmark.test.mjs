import test from 'node:test';
import assert from 'node:assert/strict';

function computeLatencyStats(durationsMs, statuses) {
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
    return { count, okCount, errorCount, errorRate, minMs: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  }
  const sorted = [...validDurations].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const pct = (p) => Math.round(sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]);
  return {
    count,
    okCount,
    errorCount,
    errorRate,
    minMs: Math.round(sorted[0]),
    avgMs: Math.round(sum / sorted.length),
    p50Ms: pct(50),
    p95Ms: pct(95),
    maxMs: Math.round(sorted[sorted.length - 1]),
  };
}

test('computeLatencyStats computes min/avg/p50/p95/max and error rate accurately', () => {
  const stats = computeLatencyStats(
    [100, 200, 150, 500, 120, 130, 140, 160, 180, 320],
    [200, 200, 200, 500, 200, 200, 201, 200, 404, 200],
  );
  assert.equal(stats.count, 10);
  assert.equal(stats.okCount, 8);
  assert.equal(stats.errorCount, 2);
  assert.equal(stats.errorRate, 20);
  assert.equal(stats.minMs, 100);
  assert.equal(stats.maxMs, 500);
  assert.equal(stats.avgMs, 200);
  assert.equal(stats.p50Ms, 150);
  assert.equal(stats.p95Ms, 500);
});

test('computeLatencyStats handles empty input safely', () => {
  const stats = computeLatencyStats([], []);
  assert.deepEqual(stats, {
    count: 0,
    okCount: 0,
    errorCount: 0,
    errorRate: 0,
    minMs: 0,
    avgMs: 0,
    p50Ms: 0,
    p95Ms: 0,
    maxMs: 0,
  });
});
