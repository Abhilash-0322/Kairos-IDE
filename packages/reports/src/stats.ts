// M11 section 3: percentiles are nearest-rank on raw samples, p(q) = sorted[ceil(q × n) − 1].

export function percentile(samples: readonly number[], q: number): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(q * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] ?? null;
}

export const median = (samples: readonly number[]): number | null => percentile(samples, 0.5);

export function mean(samples: readonly number[]): number | null {
  return samples.length === 0 ? null : samples.reduce((a, b) => a + b, 0) / samples.length;
}

/** Coefficient of variation (population standard deviation over mean); null when undefined. */
export function cv(samples: readonly number[]): number | null {
  const m = mean(samples);
  if (m === null || m === 0 || samples.length < 2) return null;
  const variance = samples.reduce((acc, x) => acc + (x - m) ** 2, 0) / samples.length;
  return Math.sqrt(variance) / Math.abs(m);
}

export interface Summary {
  n: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  min: number | null;
  max: number | null;
}

export function summarize(samples: readonly number[]): Summary {
  return {
    n: samples.length,
    p50: percentile(samples, 0.5),
    p95: percentile(samples, 0.95),
    p99: percentile(samples, 0.99),
    min: samples.length === 0 ? null : Math.min(...samples),
    max: samples.length === 0 ? null : Math.max(...samples),
  };
}
