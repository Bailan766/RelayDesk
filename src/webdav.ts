/**
 * WebDAV backup sync settings. The password is deliberately NOT part of this
 * type: it lives in the DPAPI-encrypted secret store (Rust side) so workspace
 * exports never carry it.
 */
export type WebDavSettings = {
  /** Base URL of the WebDAV collection, e.g. https://dav.example.test/remote.php/dav/files/user */
  url: string;
  username: string;
  /** Path of the backup file relative to `url`. */
  remotePath: string;
  lastSyncAt: number | null;
};

export const defaultWebDavSettings: WebDavSettings = {
  url: "",
  username: "",
  remotePath: "relaydesk/relaydesk-backup.enc.json",
  lastSyncAt: null,
};

export function sanitizeWebDavSettings(value: unknown): WebDavSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...defaultWebDavSettings };
  const raw = value as Partial<WebDavSettings>;
  const clean = (input: unknown, max: number, fallback: string) =>
    typeof input === "string" && input.length <= max ? input.trim() : fallback;
  return {
    url: clean(raw.url, 2048, ""),
    username: clean(raw.username, 256, ""),
    remotePath: clean(raw.remotePath, 512, defaultWebDavSettings.remotePath) || defaultWebDavSettings.remotePath,
    lastSyncAt: typeof raw.lastSyncAt === "number" && Number.isSafeInteger(raw.lastSyncAt) && raw.lastSyncAt > 0
      ? raw.lastSyncAt
      : null,
  };
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

/** Validate settings and build the absolute backup file URL. Throws with a user-facing message. */
export function webDavFileUrl(settings: WebDavSettings): string {
  const base = settings.url.trim();
  if (!base) throw new Error("请先填写 WebDAV 服务器地址");
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    throw new Error("WebDAV 地址格式无效");
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
    throw new Error("WebDAV 必须使用 HTTPS（本机地址除外），避免凭据与备份明文传输");
  }
  if (parsed.username || parsed.password) {
    throw new Error("请把账号密码填在下方输入框，不要写进 WebDAV 地址");
  }
  const relative = settings.remotePath.trim().replace(/^\/+/, "");
  if (!relative || relative.split("/").some(part => part === "..")) {
    throw new Error("WebDAV 远端路径无效");
  }
  const basePath = parsed.pathname.replace(/\/+$/, "");
  const encoded = relative.split("/").map(encodeURIComponent).join("/");
  return `${parsed.origin}${basePath}/${encoded}`;
}

export function webDavConfigured(settings: WebDavSettings): boolean {
  try {
    webDavFileUrl(settings);
    return settings.username.trim().length > 0;
  } catch {
    return false;
  }
}
