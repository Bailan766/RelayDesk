import { isTauri } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";

/**
 * Signed in-app updates via the Tauri updater plugin. The endpoint and public
 * key live in tauri.conf.json (GitHub Releases `latest.json`); artifacts are
 * minisign-signed in CI with TAURI_SIGNING_PRIVATE_KEY. The legacy
 * check_app_update/download_and_install_update path remains as a fallback for
 * releases published before signed artifacts existed.
 */

export type SignedUpdate = {
  version: string;
  currentVersion: string;
  date?: string;
  notes?: string;
  /** Download + install; resolves right before the app restarts/exits. */
  install: (onProgress: (downloaded: number, total: number | null) => void) => Promise<void>;
  close: () => Promise<void>;
};

export function updateProgressPercent(downloaded: number, total: number | null): number | null {
  if (!total || total <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((downloaded / total) * 100)));
}

function wrap(update: Update): SignedUpdate {
  return {
    version: update.version,
    currentVersion: update.currentVersion,
    date: update.date,
    notes: update.body,
    install: async onProgress => {
      let downloaded = 0;
      let total: number | null = null;
      await update.downloadAndInstall(event => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? null;
          onProgress(0, total);
        } else if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
          onProgress(downloaded, total);
        } else if (event.event === "Finished") {
          onProgress(total ?? downloaded, total);
        }
      });
      // Windows exits into the NSIS installer itself; other platforms need an
      // explicit relaunch. Calling relaunch after a Windows install is a
      // no-op because the process is already going away.
      await relaunch().catch(() => {});
    },
    close: async () => {
      await update.close().catch(() => {});
    },
  };
}

/**
 * Check the signed update endpoint. Returns null when up to date or when the
 * endpoint has no signed manifest yet (older releases) — callers may then
 * fall back to the legacy GitHub check. Never throws for network failures
 * unless `throwOnError` is set (manual check wants the reason).
 */
export async function checkSignedUpdate(
  options: { proxyPort?: number; throwOnError?: boolean } = {},
): Promise<SignedUpdate | null> {
  if (!isTauri()) return null;
  try {
    const update = await check({
      timeout: 15_000,
      ...(options.proxyPort ? { proxy: `http://127.0.0.1:${options.proxyPort}` } : {}),
    });
    return update ? wrap(update) : null;
  } catch (failure) {
    if (options.throwOnError) throw failure;
    return null;
  }
}
