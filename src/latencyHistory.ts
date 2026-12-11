import type { LatencyRecord } from "./workspace";

/** One latency probe result. `ms: null` means the probe failed. */
export type LatencySample = { at: number; ms: number | null };
export type LatencyHistory = Record<string, LatencySample[]>;

/** Samples kept per node; older ones are dropped so persistence stays bounded. */
export const MAX_LATENCY_SAMPLES = 50;
/** Nodes with history kept at most (most recently sampled win). */
export const MAX_LATENCY_HISTORY_NODES = 512;

export function sanitizeLatencyHistory(value: unknown, known?: Set<string>): LatencyHistory {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries: [string, LatencySample[]][] = [];
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (known && !known.has(id)) continue;
    if (!Array.isArray(raw)) continue;
    const samples: LatencySample[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const { at, ms } = item as Partial<LatencySample>;
      if (typeof at !== "number" || !Number.isSafeInteger(at) || at <= 0) continue;
      if (ms !== null && (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || ms > 60_000)) continue;
      samples.push({ at, ms: ms === null ? null : Math.round(ms) });
    }
    if (!samples.length) continue;
    samples.sort((a, b) => a.at - b.at);
    entries.push([id, samples.slice(-MAX_LATENCY_SAMPLES)]);
  }
  entries.sort((a, b) => (b[1][b[1].length - 1]?.at ?? 0) - (a[1][a[1].length - 1]?.at ?? 0));
  return Object.fromEntries(entries.slice(0, MAX_LATENCY_HISTORY_NODES));
}

/** Append probe updates to history, returning a new bounded history object. */
export function appendLatencySamples(
  history: LatencyHistory,
  updates: Record<string, LatencyRecord>,
  now: number = Date.now(),
): LatencyHistory {
  const next: LatencyHistory = { ...history };
  for (const [id, record] of Object.entries(updates)) {
    const sample: LatencySample = {
      at: record.testedAt ?? now,
      ms: record.milliseconds != null ? Math.round(record.milliseconds) : null,
    };
    const existing = next[id] ?? [];
    // A re-delivered identical result must not duplicate the last sample.
    const last = existing[existing.length - 1];
    if (last && last.at === sample.at && last.ms === sample.ms) continue;
    next[id] = [...existing, sample].slice(-MAX_LATENCY_SAMPLES);
  }
  return sanitizeLatencyHistory(next);
}

export type LatencyStats = {
  total: number;
  successes: number;
  /** 0..1, or null when there are no samples. */
  successRate: number | null;
  averageMs: number | null;
  minMs: number | null;
  maxMs: number | null;
  lastMs: number | null;
  lastAt: number | null;
};

export function latencyStats(samples: LatencySample[] | undefined): LatencyStats {
  const list = samples ?? [];
  const ok = list.filter((s): s is { at: number; ms: number } => s.ms !== null);
  const last = list[list.length - 1];
  return {
    total: list.length,
    successes: ok.length,
    successRate: list.length ? ok.length / list.length : null,
    averageMs: ok.length ? Math.round(ok.reduce((sum, s) => sum + s.ms, 0) / ok.length) : null,
    minMs: ok.length ? Math.min(...ok.map(s => s.ms)) : null,
    maxMs: ok.length ? Math.max(...ok.map(s => s.ms)) : null,
    lastMs: last?.ms ?? null,
    lastAt: last?.at ?? null,
  };
}

/**
 * SVG polyline points for a sparkline. Failed probes break the line: they are
 * returned as separate segments so the chart never implies a measurement.
 */
export function sparklineSegments(
  samples: LatencySample[] | undefined,
  width = 260,
  height = 56,
  padding = 4,
): string[] {
  const list = samples ?? [];
  const ok = list.filter((s): s is { at: number; ms: number } => s.ms !== null);
  if (!ok.length) return [];
  const min = Math.min(...ok.map(s => s.ms));
  const max = Math.max(...ok.map(s => s.ms));
  const span = Math.max(1, max - min);
  const innerW = Math.max(1, width - padding * 2);
  const innerH = Math.max(1, height - padding * 2);
  const x = (index: number) => padding + (list.length <= 1 ? innerW / 2 : (index / (list.length - 1)) * innerW);
  const y = (ms: number) => padding + innerH - ((ms - min) / span) * innerH;
  const segments: string[] = [];
  let current: string[] = [];
  list.forEach((sample, index) => {
    if (sample.ms === null) {
      if (current.length) segments.push(current.join(" "));
      current = [];
      return;
    }
    current.push(`${x(index).toFixed(1)},${y(sample.ms).toFixed(1)}`);
  });
  if (current.length) segments.push(current.join(" "));
  // A lone point still renders as a dot-sized segment for the caller.
  return segments;
}
