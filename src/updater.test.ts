import { describe, expect, it } from "vitest";
import { updateProgressPercent } from "./updater";

describe("signed updater progress", () => {
  it("computes a clamped percentage", () => {
    expect(updateProgressPercent(0, 100)).toBe(0);
    expect(updateProgressPercent(50, 200)).toBe(25);
    expect(updateProgressPercent(300, 200)).toBe(100);
  });

  it("returns null when the total size is unknown", () => {
    expect(updateProgressPercent(1024, null)).toBeNull();
    expect(updateProgressPercent(1024, 0)).toBeNull();
  });
});
