import { describe, expect, it } from "vitest";
import {
  appendLatencySamples,
  latencyStats,
  MAX_LATENCY_SAMPLES,
  sanitizeLatencyHistory,
  sparklineSegments,
} from "./latencyHistory";

describe("latency history", () => {
  it("appends bounded samples and records failures as null", () => {
    let history = appendLatencySamples({}, {
      a: { revision: "r", label: "80 ms", milliseconds: 80, testedAt: 1000 },
      b: { revision: "r", label: "失败", testedAt: 1000 },
    });
    expect(history.a).toEqual([{ at: 1000, ms: 80 }]);
    expect(history.b).toEqual([{ at: 1000, ms: null }]);
    for (let i = 0; i < MAX_LATENCY_SAMPLES + 10; i++) {
      history = appendLatencySamples(history, {
        a: { revision: "r", label: `${i} ms`, milliseconds: i, testedAt: 2000 + i },
      });
    }
    expect(history.a).toHaveLength(MAX_LATENCY_SAMPLES);
    expect(history.a[history.a.length - 1].ms).toBe(MAX_LATENCY_SAMPLES + 9);
  });

  it("does not duplicate an identical re-delivered sample", () => {
    const update = { a: { revision: "r", label: "80 ms", milliseconds: 80, testedAt: 1000 } };
    const once = appendLatencySamples({}, update);
    expect(appendLatencySamples(once, update)).toEqual(once);
  });

  it("sanitizes malformed persisted history and drops unknown nodes", () => {
    const clean = sanitizeLatencyHistory(
      {
        a: [{ at: 2, ms: 50 }, { at: 1, ms: null }, { at: "x", ms: 1 }, { at: 3, ms: 999_999 }, "junk"],
        ghost: [{ at: 1, ms: 10 }],
        broken: "nope",
      },
      new Set(["a"]),
    );
    expect(clean).toEqual({ a: [{ at: 1, ms: null }, { at: 2, ms: 50 }] });
    expect(sanitizeLatencyHistory(null)).toEqual({});
    expect(sanitizeLatencyHistory([1, 2])).toEqual({});
  });

  it("aggregates average, extremes and success rate", () => {
    const stats = latencyStats([
      { at: 1, ms: 100 },
      { at: 2, ms: null },
      { at: 3, ms: 200 },
      { at: 4, ms: 300 },
    ]);
    expect(stats).toMatchObject({
      total: 4, successes: 3, successRate: 0.75,
      averageMs: 200, minMs: 100, maxMs: 300, lastMs: 300, lastAt: 4,
    });
    expect(latencyStats(undefined)).toMatchObject({ total: 0, successRate: null, averageMs: null });
    expect(latencyStats([{ at: 1, ms: null }])).toMatchObject({ successRate: 0, averageMs: null, lastMs: null });
  });

  it("breaks the sparkline at failed probes", () => {
    const segments = sparklineSegments(
      [{ at: 1, ms: 100 }, { at: 2, ms: 120 }, { at: 3, ms: null }, { at: 4, ms: 90 }],
      104, 54, 2,
    );
    expect(segments).toHaveLength(2);
    expect(segments[0].split(" ")).toHaveLength(2);
    expect(segments[1].split(" ")).toHaveLength(1);
    expect(sparklineSegments([{ at: 1, ms: null }])).toEqual([]);
    expect(sparklineSegments(undefined)).toEqual([]);
  });
});
