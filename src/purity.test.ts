import { describe, expect, it } from "vitest";
import { googleLatencyScore, jitter, median, scorePurity } from "./purity";

describe("purity scoring (#21)", () => {
  it("residential + fast google scores pure", () => {
    const result = scorePurity({
      ipKind: "residential", isProxy: false, googleLatencyMs: [42, 48, 45],
    });
    expect(result.score).toBeGreaterThanOrEqual(85);
    expect(result.grade).toBe("纯净");
    expect(result.medianGoogleMs).toBe(45);
  });

  it("hosting + proxy flag + slow google is flagged", () => {
    const result = scorePurity({
      ipKind: "hosting", isProxy: true, googleLatencyMs: [520, 640, 480],
    });
    expect(result.score).toBeLessThan(50);
    expect(result.grade).toBe("建议淘汰");
  });

  it("unmeasured parts renormalize instead of zeroing", () => {
    const onlyIp = scorePurity({ ipKind: "residential" });
    expect(onlyIp.score).toBe(100);
    expect(onlyIp.parts.filter(part => part.score === null)).toHaveLength(4);
  });

  it("leaks and blacklist hits drag the score down", () => {
    const clean = scorePurity({ ipKind: "mobile", dnsLeak: false, blacklistHits: 0 });
    const dirty = scorePurity({ ipKind: "mobile", dnsLeak: true, blacklistHits: 2 });
    expect(dirty.score).toBeLessThan(clean.score);
  });

  it("median/jitter/google curve", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([])).toBeNull();
    expect(jitter([100, 130, 110])).toBe(25);
    expect(googleLatencyScore(80)).toBe(1);
    expect(googleLatencyScore(600)).toBe(0);
  });
});
