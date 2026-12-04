import { describe, expect, it } from "vitest";
import {
  formatBytes,
  formatEta,
  formatSpeed,
  installKindLabel,
  isCancelError,
  parseReleaseSummary,
  progressPercent,
  stageLabel,
} from "./updater";

describe("updater helpers", () => {
  it("formats byte sizes, transfer speed, and ETA cleanly", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512 * 1024)).toBe("512 KiB");
    expect(formatBytes(45 * 1024 * 1024)).toBe("45.0 MiB");

    expect(formatSpeed(0)).toBe("");
    expect(formatSpeed(420 * 1024)).toBe("420 KB/s");
    expect(formatSpeed(3.5 * 1024 * 1024)).toBe("3.5 MB/s");

    expect(formatEta(10 * 1024 * 1024, 20 * 1024 * 1024, 2 * 1024 * 1024)).toBe("约 5 秒");
    expect(formatEta(0, 120 * 1024 * 1024, 1024 * 1024)).toBe("约 2 分钟");
    expect(formatEta(100, 100, 1024 * 1024)).toBeNull();
    expect(formatEta(0, null, 1024 * 1024)).toBeNull();
  });

  it("computes progress percent and human-readable stage labels", () => {
    expect(progressPercent({ downloaded: 0, total: null, stage: "probing" })).toBeNull();
    expect(progressPercent({ downloaded: 25, total: 100, stage: "downloading" })).toBe(25);
    expect(progressPercent({ downloaded: 100, total: 100, stage: "verifying" })).toBe(100);
    expect(progressPercent({ downloaded: 100, total: 100, stage: "installing" })).toBe(100);

    expect(stageLabel({ downloaded: 0, stage: "probing" })).toContain("探测");
    expect(stageLabel({ downloaded: 10, stage: "downloading", routeLabel: "当前代理 (GitHub 官方)" })).toBe(
      "正在下载 · 当前代理 (GitHub 官方)",
    );
    expect(stageLabel({ downloaded: 10, stage: "verifying" })).toContain("SHA-256");
    expect(stageLabel({ downloaded: 10, stage: "installing" })).toContain("自动更新");
    expect(installKindLabel("portable")).toBe("便携版");
    expect(installKindLabel("installer")).toBe("安装版");
  });

  it("extracts clean release summary lines without markdown noise", () => {
    const notes = [
      "# RelayDesk 1.8.0",
      "",
      "- **连接工作台**：新增 `自动择优` 策略",
      "- **分流工作台**：一键验证连接",
      "* 便携版支持原地升级",
    ].join("\n");
    expect(parseReleaseSummary(notes)).toEqual([
      "连接工作台：新增 自动择优 策略",
      "分流工作台：一键验证连接",
      "便携版支持原地升级",
    ]);
    expect(isCancelError("已取消更新下载")).toBe(true);
    expect(isCancelError("下载失败")).toBe(false);
  });
});
