import { describe, expect, it } from "vitest";
import { BUNDLED_CORE_VERSION, isBelowVersion, realityHint, realityHintForLog } from "./realityHint";

const LOG = "ERROR outbound/vless[proxy]: reality verification failed";

describe("realityHint", () => {
  it("flags an outdated sing-box with upgrade guidance", () => {
    const hint = realityHint("sing-box", "1.14.4", LOG);
    expect(hint?.level).toBe("old");
    expect(hint?.text).toContain("内核过旧");
    expect(hint?.text).toContain("1.14.5");
  });

  it("flags an outdated mihomo with upgrade guidance", () => {
    const hint = realityHint("mihomo", "1.19.29", LOG);
    expect(hint?.level).toBe("old");
    expect(hint?.text).toContain("内核过旧");
    expect(hint?.text).toContain("1.19.30");
  });

  it("does not blame the core when it meets the threshold", () => {
    const hint = realityHint("sing-box", BUNDLED_CORE_VERSION["sing-box"], LOG);
    expect(hint?.level).toBe("ok");
    expect(hint?.text).toContain("不是内核过旧");
    expect(realityHint("mihomo", BUNDLED_CORE_VERSION.mihomo, LOG)?.level).toBe("ok");
  });

  it("treats the exact threshold version as meeting it", () => {
    expect(realityHint("sing-box", "1.14.5", LOG)?.level).toBe("ok");
    expect(realityHint("mihomo", "v1.19.30", LOG)?.level).toBe("ok");
  });

  it("ignores unrelated log lines", () => {
    expect(realityHint("sing-box", "1.14.4", "ERROR dial tcp: i/o timeout")).toBeNull();
    expect(realityHintForLog("INFO started")).toBeNull();
  });

  it("matches case-insensitively", () => {
    expect(realityHint("mihomo", "1.19.29", "Reality Verification Failed")?.level).toBe("old");
  });
});

describe("realityHintForLog", () => {
  it("prioritizes the outdated core when either bundled core is below threshold", () => {
    const hint = realityHintForLog(LOG, { "sing-box": "1.15.0-alpha.14", mihomo: "1.19.29" });
    expect(hint?.level).toBe("old");
    expect(hint?.core).toBe("mihomo");
  });

  it("reports ok with the current bundled cores", () => {
    expect(realityHintForLog(LOG)?.level).toBe("ok");
  });
});

describe("isBelowVersion", () => {
  it("compares numeric segments, ignoring prerelease suffixes", () => {
    expect(isBelowVersion("1.15.0-alpha.14", [1, 14, 5])).toBe(false);
    expect(isBelowVersion("1.14.4", [1, 14, 5])).toBe(true);
    expect(isBelowVersion("2.0", [1, 19, 30])).toBe(false);
  });
});
