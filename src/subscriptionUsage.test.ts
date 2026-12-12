import { describe, expect, it } from "vitest";
import { parseSubscriptionUserinfo, summarizeUsage } from "./subscriptionUsage";

const GiB = 1024 ** 3;
const now = Date.UTC(2026, 11, 12); // fixed clock for deterministic expiry math
const inDays = (days: number) => Math.floor((now + days * 86_400_000) / 1000);

describe("parseSubscriptionUserinfo", () => {
  it("parses the standard header fields", () => {
    expect(parseSubscriptionUserinfo("upload=1024; download=2048; total=107374182400; expire=1893456000"))
      .toEqual({ upload: 1024, download: 2048, total: 107374182400, expire: 1893456000 });
  });

  it("tolerates spacing, case, unknown and malformed fields", () => {
    expect(parseSubscriptionUserinfo(" Upload = 10 ;foo=bar;download=oops;total=100;expire=-5;broken"))
      .toEqual({ upload: 10, total: 100 });
  });

  it("returns null for empty or unusable headers", () => {
    expect(parseSubscriptionUserinfo(null)).toBeNull();
    expect(parseSubscriptionUserinfo("")).toBeNull();
    expect(parseSubscriptionUserinfo("foo=bar")).toBeNull();
    expect(parseSubscriptionUserinfo("total=99999999999999999999")).toBeNull();
  });
});

describe("summarizeUsage", () => {
  it("reports a healthy subscription", () => {
    const summary = summarizeUsage({ upload: 10 * GiB, download: 30 * GiB, total: 100 * GiB, expire: inDays(30) }, now);
    expect(summary.used).toBe(40 * GiB);
    expect(summary.remaining).toBe(60 * GiB);
    expect(summary.percent).toBeCloseTo(40);
    expect(summary.daysLeft).toBe(30);
    expect(summary.state).toBe("ok");
    expect(summary.warnings).toEqual([]);
  });

  it("warns at 80% traffic and 7 days to expiry", () => {
    const summary = summarizeUsage({ upload: 0, download: 85 * GiB, total: 100 * GiB, expire: inDays(7) }, now);
    expect(summary.state).toBe("warning");
    expect(summary.warnings).toHaveLength(2);
  });

  it("escalates to critical at 90% traffic or 3 days to expiry", () => {
    expect(summarizeUsage({ upload: 95 * GiB, download: 0, total: 100 * GiB }, now).state).toBe("critical");
    expect(summarizeUsage({ expire: inDays(3) }, now).state).toBe("critical");
    expect(summarizeUsage({ expire: inDays(1) }, now).daysLeft).toBe(1);
  });

  it("flags expired and exhausted subscriptions", () => {
    expect(summarizeUsage({ expire: inDays(-1) }, now).state).toBe("expired");
    const exhausted = summarizeUsage({ upload: 60 * GiB, download: 60 * GiB, total: 100 * GiB }, now);
    expect(exhausted.state).toBe("exhausted");
    expect(exhausted.remaining).toBe(0);
    expect(exhausted.percent).toBe(100);
  });

  it("handles missing and partial usage without inventing numbers", () => {
    const empty = summarizeUsage(null, now);
    expect(empty).toMatchObject({ used: null, total: null, percent: null, daysLeft: null, state: "ok" });
    const partial = summarizeUsage({ download: 5 * GiB }, now);
    expect(partial.used).toBeNull();
    expect(partial.percent).toBeNull();
    expect(summarizeUsage({ upload: 1, download: 1, total: 0 }, now).percent).toBeNull();
  });
});
