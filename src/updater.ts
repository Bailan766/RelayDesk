export type InstallKind = "installer" | "portable";

export type UpdateRouteMode = "auto" | "proxy" | "direct" | "mirror";

export type AppUpdateInfo = {
  current: string;
  latest: string;
  hasUpdate: boolean;
  installKind: InstallKind;
  releaseUrl: string;
  downloadUrl?: string | null;
  mirrorDownloadUrl?: string | null;
  expectedSha256?: string | null;
  assetSize?: number | null;
  cachedReady?: boolean;
  proxyActive?: boolean;
  notes: string;
};

export type UpdateDownloadStage =
  | "probing"
  | "downloading"
  | "verifying"
  | "preparing"
  | "installing";

export type UpdateDownloadProgress = {
  taskId?: string;
  canCancel?: boolean;
  downloaded: number;
  total?: number | null;
  speedBps?: number;
  stage: UpdateDownloadStage;
  routeLabel?: string;
  message?: string | null;
};

export type LastUpdateResult = {
  status: "succeeded" | "failed" | "pending_confirmation" | "recovery_available" | "rolled_back" | "recovery_failed";
  failureStage?: string;
  recoveryPath?: string;
  rollbackPath?: string;
  targetVersion: string;
  message: string;
  exitCode?: number | null;
  installerPath?: string | null;
  logPath?: string | null;
  timestamp: number;
};

export const updateRouteOptions: { value: UpdateRouteMode; label: string; hint: string }[] = [
  { value: "auto", label: "智能择优（推荐）", hint: "优先可用高速线路，偏慢或中断自动切换并断点续传" },
  { value: "proxy", label: "当前代理 · GitHub", hint: "通过当前已连接的 RelayDesk 代理直连 GitHub 官方下载" },
  { value: "mirror", label: "国内镜像加速", hint: "依次尝试多个国内 GitHub 镜像源，须通过 SHA-256 校验" },
  { value: "direct", label: "GitHub 官方直连", hint: "不走代理直接连接 GitHub 官方发布源" },
];

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${Math.round(bytes)} B`;
}

export function formatSpeed(bytesPerSec: number | undefined): string {
  if (!bytesPerSec || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "";
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  if (bytesPerSec >= 1024) return `${Math.round(bytesPerSec / 1024)} KB/s`;
  return `${Math.round(bytesPerSec)} B/s`;
}

export function formatEta(
  downloaded: number,
  total: number | null | undefined,
  speedBps: number | undefined,
): string | null {
  if (!total || total <= downloaded || !speedBps || speedBps < 1024) return null;
  const seconds = Math.ceil((total - downloaded) / speedBps);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds < 60) return `约 ${seconds} 秒`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins < 60) return secs > 0 ? `约 ${mins} 分 ${secs} 秒` : `约 ${mins} 分钟`;
  return "超过 1 小时";
}

export function progressPercent(progress: UpdateDownloadProgress): number | null {
  if (progress.stage === "verifying" || progress.stage === "preparing" || progress.stage === "installing") {
    return 100;
  }
  if (progress.stage === "probing") return null;
  if (!progress.total || progress.total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((progress.downloaded / progress.total) * 100)));
}

export function stageLabel(progress: UpdateDownloadProgress): string {
  switch (progress.stage) {
    case "probing":
      return "正在探测最快下载线路…";
    case "verifying":
      return "正在校验安装包 SHA-256 指纹…";
    case "preparing":
      return "校验通过，正在准备安装文件…";
    case "installing":
      return "准备完成，正在退出并启动自动更新…";
    case "downloading":
    default:
      return progress.routeLabel ? `正在下载 · ${progress.routeLabel}` : "正在下载更新包…";
  }
}

export function installKindLabel(kind: InstallKind | undefined): string {
  return kind === "portable" ? "便携版" : "安装版";
}

export function parseReleaseSummary(notes: string, maxItems = 6): string[] {
  const lines = notes
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .filter(line => !line.startsWith("#"))
    .map(line =>
      line
        .replace(/^[-*+]\s+/, "")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .trim(),
    )
    .filter(Boolean);
  return lines.slice(0, maxItems);
}

export function isCancelError(message: string): boolean {
  return message.includes("已取消");
}
