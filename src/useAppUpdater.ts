import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  isCancelError,
  type AppUpdateInfo,
  type LastUpdateResult,
  type UpdateDownloadProgress,
  type UpdateRouteMode,
} from "./updater";

export type AppUpdaterController = {
  info?: AppUpdateInfo;
  checking: boolean;
  installing: boolean;
  cancelling: boolean;
  progress?: UpdateDownloadProgress;
  feedback: string;
  error: string;
  lastResult: LastUpdateResult | null;
  routeMode: UpdateRouteMode;
  setRouteMode: (mode: UpdateRouteMode) => void;
  checkForUpdate: (silent?: boolean) => Promise<void>;
  startUpdate: (overrideMode?: UpdateRouteMode) => Promise<void>;
  cancelUpdate: () => Promise<void>;
  openDownloadedUpdate: () => Promise<void>;
  openReleasePage: (useMirror?: boolean) => Promise<void>;
  openUpdateLog: () => Promise<void>;
  dismissLastResult: () => Promise<void>;
};

export function useAppUpdater(): AppUpdaterController {
  const [info, setInfo] = useState<AppUpdateInfo>();
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState<UpdateDownloadProgress>();
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const [lastResult, setLastResult] = useState<LastUpdateResult | null>(null);
  const [routeMode, setRouteMode] = useState<UpdateRouteMode>("auto");

  const checkingRef = useRef(false);
  const installingRef = useRef(false);
  const taskIdRef = useRef<string>();

  const checkForUpdate = useCallback(async (silent = false) => {
    if (!isTauri() || checkingRef.current) return;
    checkingRef.current = true;
    setChecking(true);
    if (!silent) {
      setError("");
      setFeedback("");
    }
    try {
      const next = await invoke<AppUpdateInfo>("check_app_update");
      setInfo(next);
      if (!silent) {
        setFeedback(
          next.hasUpdate
            ? `发现新版本 v${next.latest}`
            : `当前已是最新版本 v${next.current}`,
        );
      }
    } catch (failure) {
      if (!silent) {
        setError(typeof failure === "string" ? failure : "检查更新失败，请稍后重试");
      }
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let unlisten: (() => void) | undefined;

    void listen<UpdateDownloadProgress>("update-download-progress", event => {
      if (active && taskIdRef.current === event.payload.taskId) setProgress(event.payload);
    }).then(fn => {
      if (active) unlisten = fn;
      else fn();
    });

    let resultTimer: number;
    async function readResult() {
      try {
        const result = await invoke<LastUpdateResult | null>('get_last_update_result');
        if (!active) return;
        if (result) setLastResult(result);
        if (result?.status === 'pending_confirmation') resultTimer = window.setTimeout(readResult, 1500);
      } catch { /* Keep the previous observed result. */ }
    }
    void readResult();

    const timer = window.setTimeout(() => {
      if (active) void checkForUpdate(true);
    }, 3500);

    return () => {
      active = false;
      window.clearTimeout(timer);
      window.clearTimeout(resultTimer);
      unlisten?.();
    };
  }, [checkForUpdate]);

  const startUpdate = useCallback(
    async (overrideMode?: UpdateRouteMode) => {
      if (!isTauri() || !info?.downloadUrl || installingRef.current) return;
      const mode = overrideMode ?? routeMode;
      installingRef.current = true;
      const taskId = crypto.randomUUID(); taskIdRef.current = taskId;
      setInstalling(true);
      setCancelling(false);
      setError("");
      setFeedback("");
      setProgress({
        downloaded: 0,
        total: info.assetSize ?? null,
        speedBps: 0,
        stage: info.cachedReady ? "verifying" : "probing",
        routeLabel: "",
        message: info.cachedReady ? "检测到已下载安装包，正在校验完整性…" : null,
      });
      try {
        await invoke<boolean>("download_and_install_update", {
          taskId,
          downloadUrl: info.downloadUrl,
          expectedSha256: info.expectedSha256 ?? null,
          routeMode: mode,
          targetVersion: info.latest,
          installKind: info.installKind,
          expectedSize: info.assetSize ?? null,
        });
        setFeedback(`v${info.latest} 已准备就绪，正在重启完成更新…`);
      } catch (failure) {
        const message = typeof failure === "string" ? failure : "下载或安装更新失败";
        if (isCancelError(message)) {
          setFeedback("已取消下载，进度断点已保留，可随时继续更新");
          setError("");
        } else {
          setError(message);
        }
        installingRef.current = false;
        setInstalling(false);
        setCancelling(false);
        setProgress(undefined);
      }
    },
    [info, routeMode],
  );

  const cancelUpdate = useCallback(async () => {
    if (!isTauri() || !installingRef.current || progress?.canCancel === false) return;
    setCancelling(true);
    try {
      await invoke("cancel_app_update", { taskId: taskIdRef.current });
    } catch {
      setCancelling(false);
    }
  }, [progress?.canCancel]);

  const openDownloadedUpdate = useCallback(async () => {
    if (!isTauri()) return;
    setError("");
    try {
      await invoke("open_downloaded_update");
      setFeedback("已打开下载好的更新文件，可按向导手动完成安装");
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "无法打开已下载的更新文件");
    }
  }, []);

  const openReleasePage = useCallback(
    async (useMirror = false) => {
      if (!isTauri() || !info) return;
      const url = useMirror
        ? (info.mirrorDownloadUrl ?? info.releaseUrl)
        : (info.downloadUrl ?? info.releaseUrl);
      setError("");
      try {
        await invoke("open_release_page", { url });
      } catch (failure) {
        setError(typeof failure === "string" ? failure : "无法打开更新发布页");
      }
    },
    [info],
  );

  const openUpdateLog = useCallback(async () => {
    if (!isTauri()) return;
    try {
      await invoke("open_log_folder");
    } catch {
      setError("无法打开日志目录");
    }
  }, []);

  const dismissLastResult = useCallback(async () => {
    setLastResult(null);
    if (!isTauri()) return;
    try {
      await invoke("clear_last_update_result");
    } catch {
      // Ignore cleanup errors after dismissing locally.
    }
  }, []);

  return {
    info,
    checking,
    installing,
    cancelling,
    progress,
    feedback,
    error,
    lastResult,
    routeMode,
    setRouteMode,
    checkForUpdate,
    startUpdate,
    cancelUpdate,
    openDownloadedUpdate,
    openReleasePage,
    openUpdateLog,
    dismissLastResult,
  };
}
