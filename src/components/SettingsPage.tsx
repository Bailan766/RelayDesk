import { SchemesPanel } from "./SchemesPanel";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { decryptBackup, encryptBackup, isEncryptedBackup } from "../backupCrypto";
import { selectionStrategies, type SelectionStrategy } from "../workbench";
import type { AppUpdaterController } from "../useAppUpdater";
import {
  formatBytes,
  formatEta,
  formatSpeed,
  installKindLabel,
  parseReleaseSummary,
  progressPercent,
  stageLabel,
  updateRouteOptions,
  type UpdateRouteMode,
} from "../updater";
import {
  defaultHotkeys,
  defaultProbeUrl,
  defaultSystemProxyBypass,
  deserializeWorkspace,
  serializeWorkspace,
  type CloseAction,
  type GlobalHotkeys,
  type ThemeMode,
  type TunStack,
  type Workspace,
} from "../workspace";

export type TunServiceStatus = {
  installed: boolean;
  running: boolean;
  version: string | null;
  upToDate: boolean;
};

export type HotkeyErrors = {
  toggleProxy?: string | null;
  cycleRouting?: string | null;
  showWindow?: string | null;
};

function recordHotkeyFromEvent(e: KeyboardEvent<HTMLInputElement>): string | null {
  if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return null;
  const mods: string[] = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (e.metaKey) mods.push("Win");
  if (!mods.length) return null;

  let key = "";
  if (e.code.startsWith("Key") && e.code.length === 4) key = e.code.slice(3).toUpperCase();
  else if (e.code.startsWith("Digit") && e.code.length === 6) key = e.code.slice(5);
  else if (/^F([1-9]|1[0-2])$/.test(e.code)) key = e.code;
  else if (e.code === "Space") key = "Space";
  else if (e.code === "Tab") key = "Tab";
  else if (e.code === "Insert") key = "Insert";
  else if (e.code === "Delete") key = "Delete";
  else if (e.code === "Home") key = "Home";
  else if (e.code === "End") key = "End";
  else if (e.code === "PageUp") key = "PageUp";
  else if (e.code === "PageDown") key = "PageDown";
  else if (e.code === "ArrowUp") key = "Up";
  else if (e.code === "ArrowDown") key = "Down";
  else if (e.code === "ArrowLeft") key = "Left";
  else if (e.code === "ArrowRight") key = "Right";
  else return null;

  return `${mods.join("+")}+${key}`;
}

export function SettingsPage({
  workspace,
  ready,
  busy,
  running,
  elevated,
  serviceStatus,
  serviceBusy,
  hotkeyErrors,
  updater,
  onInstallService,
  onUninstallService,
  onSave,
  onSwitchScheme,
}: {
  onSwitchScheme: (id: string) => Promise<void>;
  workspace: Workspace;
  ready: boolean;
  busy: boolean;
  running: boolean;
  elevated: boolean;
  serviceStatus: TunServiceStatus | null;
  serviceBusy: boolean;
  hotkeyErrors?: HotkeyErrors;
  updater: AppUpdaterController;
  onInstallService: () => void;
  onUninstallService: () => void;
  onSave: (edit: (previous: Workspace) => Workspace) => Promise<void>;
}) {
  const [autostart, setAutostart] = useState(false);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [bypassDraft, setBypassDraft] = useState(workspace.systemProxyBypass);
  const [probeUrlDraft, setProbeUrlDraft] = useState(workspace.probeUrl);
  const [feedback, setFeedback] = useState("");
  const [repoCopied, setRepoCopied] = useState(false);
  const [exportPassword, setExportPassword] = useState("");
  const [pendingEncryptedImport, setPendingEncryptedImport] = useState<{ name: string; raw: string }>();
  const [restorePreview, setRestorePreview] = useState<Workspace>();
  const [importPassword, setImportPassword] = useState("");
  const [cryptoBusy, setCryptoBusy] = useState(false);
  const [error, setError] = useState("");
  const backupInputRef = useRef<HTMLInputElement>(null);

  function saveHotkey(field: keyof GlobalHotkeys, value: string) {
    void onSave(s => ({
      ...s,
      hotkeys: { ...(s.hotkeys ?? defaultHotkeys), [field]: value },
    }));
  }

  useEffect(() => {
    setBypassDraft(workspace.systemProxyBypass);
  }, [workspace.systemProxyBypass]);

  useEffect(() => {
    setProbeUrlDraft(workspace.probeUrl);
  }, [workspace.probeUrl]);

  useEffect(() => {
    if (!isTauri()) return;
    void invoke<boolean>("get_autostart").then(setAutostart).catch(() => {});
  }, []);

  async function toggleAutostart(next: boolean) {
    if (!isTauri() || autostartBusy) return;
    setAutostartBusy(true);
    setError("");
    try {
      await invoke("set_autostart", { enabled: next });
      setAutostart(next);
      setFeedback(next ? "已开启开机自启" : "已关闭开机自启");
    } catch (e) {
      setError(typeof e === "string" ? e : "修改开机自启失败");
    } finally {
      setAutostartBusy(false);
    }
  }

  async function elevate() {
    if (!isTauri()) return;
    setError("");
    try {
      await invoke("relaunch_elevated");
    } catch (e) {
      setError(typeof e === "string" ? e : "未完成管理员权限重启");
    }
  }

  return (
    <div className="settings-grid">
      <SchemesPanel workspace={workspace} disabled={!ready || busy} onSave={onSave} onSwitch={onSwitchScheme} />
      {feedback && <div className="notice" role="status">{feedback}</div>}
      {error && <div className="notice is-error" role="alert">{error}</div>}
      {restorePreview && <section className="panel" aria-label="备份恢复预览">
        <h2>恢复预览</h2><p>{restorePreview.subscriptions.length} 份订阅 · {restorePreview.rules.length} 条规则 · {restorePreview.schemes.length} 个方案。迁移检查已通过。</p>
        <p className="rule-hint">确认前保留当前数据；恢复前自动保存一份 DPAPI 加密工作区副本。</p>
        <button className="mini-btn is-primary" disabled={busy || running || cryptoBusy} onClick={async () => {
          setCryptoBusy(true); setError('');
          try {
            const recoveryPath = isTauri() ? await invoke<string | null>('snapshot_workspace') : null;
            await onSave(() => restorePreview);
            setRestorePreview(undefined); setFeedback(`已恢复备份${recoveryPath ? `；原工作区保存在 ${recoveryPath}` : ''}`);
          } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
          finally { setCryptoBusy(false); }
        }}>确认恢复</button>
        <button className="mini-btn" disabled={cryptoBusy} onClick={() => setRestorePreview(undefined)}>取消</button>
      </section>}

      <section className="panel">
        <div className="panel-head"><h2>外观与启动</h2></div>
        <div className="setting-item">
          <div className="setting-label">
            <strong>界面主题</strong>
            <small>支持浅色、深色或自动跟随 Windows 系统颜色模式</small>
          </div>
          <select
            aria-label="界面主题"
            className="toolbar-select"
            value={workspace.theme}
            disabled={!ready}
            onChange={e => { const value = e.target.value as ThemeMode; void onSave(s => ({ ...s, theme: value })); }}
          >
            <option value="system">跟随系统</option>
            <option value="light">浅色</option>
            <option value="dark">深色</option>
          </select>
        </div>
        <div className="setting-item">
          <div className="setting-label">
            <strong>关闭主窗口时</strong>
            <small>选择隐藏到系统托盘继续代理，或直接停止并退出应用</small>
          </div>
          <select
            aria-label="关闭主窗口行为"
            className="toolbar-select"
            value={workspace.closeAction}
            disabled={!ready}
            onChange={e => { const value = e.target.value as CloseAction; void onSave(s => ({ ...s, closeAction: value })); }}
          >
            <option value="tray">最小化到托盘</option>
            <option value="exit">直接彻底退出</option>
          </select>
        </div>
        <div className="setting-item">
          <div className="setting-label">
            <strong>开机自启</strong>
            <small>登录当前 Windows 账户时自动启动 RelayDesk</small>
          </div>
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={autostart}
              disabled={!isTauri() || autostartBusy}
              onChange={e => void toggleAutostart(e.target.checked)}
            />
            <span>{autostart ? "已开启" : "未开启"}</span>
          </label>
        </div>
        <div className="setting-item">
          <div className="setting-label">
            <strong>启动后自动连接</strong>
            <small>打开应用时自动连接上次选中的节点或 Mihomo 原配置</small>
          </div>
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={workspace.autoConnect}
              disabled={!ready}
              onChange={e => { const value = e.target.checked; void onSave(s => ({ ...s, autoConnect: value })); }}
            />
            <span>启用</span>
          </label>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head"><h2>网络与代理入口</h2></div>
        <div className="setting-item">
          <div className="setting-label">
            <strong>允许局域网连接（Allow LAN）</strong>
            <small>启用后本地 HTTP/SOCKS5 入口监听 0.0.0.0，供同局域网设备接入（重连生效）</small>
          </div>
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={workspace.allowLan}
              disabled={!ready || busy || running}
              onChange={e => { const value = e.target.checked; void onSave(s => ({ ...s, allowLan: value })); }}
            />
            <span>{workspace.allowLan ? "允许" : "仅本机"}</span>
          </label>
        </div>
        <FixedPortSetting
          key={String(workspace.proxyPort)}
          value={workspace.proxyPort}
          disabled={!ready || busy || running}
          onChange={changed => onSave(s => ({ ...s, proxyPort: changed }))}
        />
        <form
          className="rule-form"
          style={{ marginTop: 12, marginBottom: 4 }}
          onSubmit={e => {
            e.preventDefault();
            const value = bypassDraft.trim() || defaultSystemProxyBypass;
            void onSave(s => ({ ...s, systemProxyBypass: value })).then(() => setFeedback("已保存系统代理绕过列表"));
          }}
        >
          <label style={{ flex: "1 1 280px", display: "grid", gap: 4 }}>
            <span style={{ fontSize: 13, fontWeight: 600 }}>系统代理绕过列表（分号分隔）</span>
            <input
              value={bypassDraft}
              disabled={!ready || busy || running}
              onChange={e => setBypassDraft(e.target.value)}
            />
          </label>
          <button type="submit" className="mini-btn is-primary" disabled={!ready || busy || running || bypassDraft === workspace.systemProxyBypass}>
            保存绕过列表
          </button>
          <button
            type="button"
            className="mini-btn"
            disabled={!ready || busy || running || workspace.systemProxyBypass === defaultSystemProxyBypass}
            onClick={() => {
              setBypassDraft(defaultSystemProxyBypass);
              void onSave(s => ({ ...s, systemProxyBypass: defaultSystemProxyBypass }));
            }}
          >
            恢复默认
          </button>
        </form>
        <div className="setting-item" style={{ marginTop: 12 }}>
          <div className="setting-label">
            <strong>系统代理实时守护（防外部篡改）</strong>
            <small>基于 Windows 注册表实时监听，检测到系统代理被其他程序改写时自动写回</small>
          </div>
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={workspace.systemProxyGuard}
              disabled={!ready}
              onChange={e => { const value = e.target.checked; void onSave(s => ({ ...s, systemProxyGuard: value })); }}
            />
            <span>{workspace.systemProxyGuard ? "自动写回守护" : "仅提醒"}</span>
          </label>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head"><h2>Windows TUN 与权限</h2></div>
        <div className="setting-item">
          <div className="setting-label">
            <strong>后台服务模式（免 UAC 开 TUN）</strong>
            <small>
              {serviceStatus?.installed && serviceStatus.running && serviceStatus.upToDate
                ? `服务已运行（v${serviceStatus.version}）：开启 TUN 无需再次提权或弹 UAC`
                : serviceStatus?.installed
                  ? "服务已安装但未启动或版本过期，建议更新后即可免 UAC 开 TUN"
                  : "一次授权安装 Windows 后台服务，之后普通权限启停 TUN 零弹窗"}
            </small>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {serviceStatus?.installed ? (
              <>
                <span className={`tag ${serviceStatus.running && serviceStatus.upToDate ? "is-good" : "is-warn"}`}>
                  {serviceStatus.running && serviceStatus.upToDate ? "运行中 · 免 UAC" : "需更新 / 未启动"}
                </span>
                {(!serviceStatus.running || !serviceStatus.upToDate) && (
                  <button
                    type="button"
                    className="mini-btn is-primary"
                    disabled={!isTauri() || serviceBusy || busy}
                    onClick={onInstallService}
                  >
                    {serviceBusy ? "处理中…" : "更新并启动服务"}
                  </button>
                )}
                <button
                  type="button"
                  className="mini-btn"
                  disabled={!isTauri() || serviceBusy || busy}
                  onClick={onUninstallService}
                >
                  {serviceBusy ? "处理中…" : "卸载服务"}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="mini-btn is-primary"
                disabled={!isTauri() || serviceBusy || busy}
                onClick={onInstallService}
              >
                {serviceBusy ? "安装中…" : "安装并启用服务"}
              </button>
            )}
          </div>
        </div>
        <div className="setting-item">
          <div className="setting-label">
            <strong>当前进程权限</strong>
            <small>
              {elevated
                ? "已以管理员身份运行，TUN 模式无需再次授权"
                : "普通权限：启动 TUN 时会弹出 UAC 授权"}
            </small>
          </div>
          {elevated ? (
            <span className="tag is-good">管理员权限</span>
          ) : (
            <button type="button" className="mini-btn is-primary" disabled={!isTauri() || busy} onClick={() => void elevate()}>
              以管理员身份重启
            </button>
          )}
        </div>
        <div className="setting-item">
          <div className="setting-label">
            <strong>TUN 启用 IPv6 地址（双栈接管）</strong>
            <small>Windows 若未启用 IPv6 仍会自动回退 IPv4 就绪；关闭此项可强制仅分配 IPv4 虚拟网卡</small>
          </div>
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={workspace.tunIpv6}
              disabled={!ready || busy || running}
              onChange={e => { const value = e.target.checked; void onSave(s => ({ ...s, tunIpv6: value })); }}
            />
            <span>{workspace.tunIpv6 ? "双栈" : "仅 IPv4"}</span>
          </label>
        </div>
        <div className="setting-item">
          <div className="setting-label">
            <strong>TUN 协议栈（Stack）</strong>
            <small>若遇到特定防火墙或虚拟网卡冲突导致断流，建议切换为 gVisor 兼容栈（重连生效）</small>
          </div>
          <select
            aria-label="TUN 协议栈"
            className="toolbar-select"
            value={workspace.tunStack}
            disabled={!ready || busy || running}
            onChange={e => { const value = e.target.value as TunStack; void onSave(s => ({ ...s, tunStack: value })); }}
          >
            <option value="mixed">Mixed 混合栈（推荐）</option>
            <option value="gvisor">gVisor（兼容优先）</option>
            <option value="system">System（系统原生栈）</option>
          </select>
        </div>
        <div className="setting-item">
          <div className="setting-label">
            <strong>TUN 严格路由（strict-route）</strong>
            <small>防止 Windows 多宿主 DNS 泄漏；如与 WSL、Hyper-V 或企业 VPN 冲突可关闭（重连生效）</small>
          </div>
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={workspace.tunStrictRoute}
              disabled={!ready || busy || running}
              onChange={e => { const value = e.target.checked; void onSave(s => ({ ...s, tunStrictRoute: value })); }}
            />
            <span>{workspace.tunStrictRoute ? "严格收口" : "宽松兼容"}</span>
          </label>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head"><h2>测速与容灾恢复</h2></div>
        <div className="setting-item">
          <div className="setting-label">
            <strong>内核意外退出时自动恢复</strong>
            <small>系统代理、本地端口以及管理员权限下的 TUN 均可在意外退出后自动拉起</small>
          </div>
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={workspace.autoReconnect}
              disabled={!ready}
              onChange={e => { const value = e.target.checked; void onSave(s => ({ ...s, autoReconnect: value })); }}
            />
            <span>开启</span>
          </label>
        </div>
        <div className="setting-item">
          <div className="setting-label">
            <strong>节点模式选线策略（sing-box）</strong>
            <small>
              {selectionStrategies.find(item => item.value === workspace.selectionStrategy)?.description}
            </small>
          </div>
          <select
            aria-label="节点模式选线策略"
            value={workspace.selectionStrategy}
            disabled={!ready}
            onChange={e => { const value = e.target.value as SelectionStrategy; void onSave(s => ({ ...s, selectionStrategy: value })); }}
          >
            {selectionStrategies.map(item => (
              <option key={item.value} value={item.value}>{item.label}</option>
            ))}
          </select>
        </div>
        <div className="setting-item">
          <div className="setting-label">
            <strong>Mihomo 原配置失联自动换线</strong>
            <small>仅作用于 Mihomo 原配置：确认非本机物理断网且连续两次探测失败后，自动切换策略组备用线路</small>
          </div>
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={workspace.autoFailover}
              disabled={!ready}
              onChange={e => { const value = e.target.checked; void onSave(s => ({ ...s, autoFailover: value })); }}
            />
            <span>开启</span>
          </label>
        </div>
        <form
          className="rule-form"
          style={{ marginTop: 12, marginBottom: 0 }}
          onSubmit={e => {
            e.preventDefault();
            try {
              const parsed = new URL(probeUrlDraft.trim());
              if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
                throw new Error();
              }
              setError("");
              void onSave(s => ({ ...s, probeUrl: parsed.href })).then(() => setFeedback("已保存测速地址"));
            } catch {
              setError("请输入有效的 HTTP/HTTPS 测速 URL");
            }
          }}
        >
          <label style={{ flex: "1 1 280px", display: "grid", gap: 4 }}>
            <span style={{ fontSize: 13, fontWeight: 600 }}>延迟测速 URL</span>
            <input
              value={probeUrlDraft}
              disabled={!ready}
              onChange={e => setProbeUrlDraft(e.target.value)}
            />
          </label>
          <button type="submit" className="mini-btn is-primary" disabled={!ready || probeUrlDraft.trim() === workspace.probeUrl}>
            保存测速地址
          </button>
          <button
            type="button"
            className="mini-btn"
            disabled={!ready || workspace.probeUrl === defaultProbeUrl}
            onClick={() => {
              setProbeUrlDraft(defaultProbeUrl);
              void onSave(s => ({ ...s, probeUrl: defaultProbeUrl }));
            }}
          >
            恢复默认
          </button>
        </form>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>全局快捷键（Windows）</h2>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="mini-btn"
              disabled={!ready || !isTauri()}
              onClick={() =>
                void onSave(s => ({
                  ...s,
                  hotkeys: {
                    toggleProxy: "Ctrl+Alt+P",
                    cycleRouting: "Ctrl+Alt+M",
                    showWindow: "Ctrl+Alt+R",
                  },
                })).then(() => setFeedback("已应用推荐全局快捷键（Ctrl+Alt+P/M/R）"))
              }
            >
              填入推荐组合
            </button>
            <button
              type="button"
              className="mini-btn"
              disabled={!ready || (!workspace.hotkeys.toggleProxy && !workspace.hotkeys.cycleRouting && !workspace.hotkeys.showWindow)}
              onClick={() => void onSave(s => ({ ...s, hotkeys: { ...defaultHotkeys } }))}
            >
              全部清空
            </button>
          </div>
        </div>
        {(
          [
            ["toggleProxy", "一键开关代理", "在后台或最小化时快速连接 / 断开当前代理", hotkeyErrors?.toggleProxy],
            ["cycleRouting", "循环切换路由模式", "按「规则 → 全局 → 直连」循环切换", hotkeyErrors?.cycleRouting],
            ["showWindow", "显示 / 唤起主窗口", "从系统托盘恢复并前置 RelayDesk 窗口", hotkeyErrors?.showWindow],
          ] as const
        ).map(([field, title, desc, fieldError]) => (
          <div className="setting-item" key={field}>
            <div className="setting-label">
              <strong>{title}</strong>
              <small>{desc}</small>
              {fieldError && <small className="error">{fieldError}</small>}
            </div>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input
                aria-label={title}
                readOnly
                style={{ width: 170, textAlign: "center", fontFamily: "ui-monospace, Consolas, monospace" }}
                value={workspace.hotkeys[field] || ""}
                placeholder="点击后按下组合键"
                disabled={!ready || !isTauri()}
                onKeyDown={e => {
                  if (e.key === "Escape") {
                    e.currentTarget.blur();
                    return;
                  }
                  if ((e.key === "Backspace" || e.key === "Delete") && !e.ctrlKey && !e.altKey && !e.shiftKey) {
                    e.preventDefault();
                    saveHotkey(field, "");
                    return;
                  }
                  const combo = recordHotkeyFromEvent(e);
                  if (combo) {
                    e.preventDefault();
                    e.stopPropagation();
                    saveHotkey(field, combo);
                  }
                }}
              />
              {workspace.hotkeys[field] && (
                <button type="button" className="mini-btn" onClick={() => saveHotkey(field, "")}>清除</button>
              )}
            </div>
          </div>
        ))}
      </section>

      <section className="panel">
        <div className="panel-head"><h2>备份与恢复</h2></div>
        <div className="setting-item" style={{ alignItems: "flex-start" }}>
          <div className="setting-label">
            <strong>导出 / 导入工作区配置</strong>
            <small>支持可选 AES-256-GCM 密码加密备份；未输入密码则导出普通 JSON</small>
          </div>
          <div style={{ display: "grid", gap: 8, justifyItems: "end" }}>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <input
                type="password"
                aria-label="导出备份加密密码"
                placeholder="可选加密密码（≥4位）"
                value={exportPassword}
                disabled={!ready || cryptoBusy}
                style={{ width: 190 }}
                onChange={e => setExportPassword(e.target.value)}
              />
              <button
                type="button"
                className="mini-btn"
                disabled={!ready || cryptoBusy}
                onClick={async () => {
                  setError("");
                  setCryptoBusy(true);
                  try {
                    const plain = serializeWorkspace(workspace);
                    const useEncrypt = exportPassword.length > 0;
                    const output = useEncrypt ? await encryptBackup(plain, exportPassword) : plain;
                    const blob = new Blob([output], { type: "application/json;charset=utf-8" });
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement("a");
                    link.href = url;
                    const date = new Date().toISOString().slice(0, 10);
                    link.download = useEncrypt ? `relaydesk-backup-${date}.enc.json` : `relaydesk-backup-${date}.json`;
                    link.click();
                    URL.revokeObjectURL(url);
                    setFeedback(useEncrypt ? "已加密导出工作区备份（AES-256-GCM）" : "已导出明文工作区备份 JSON");
                  } catch (failure) {
                    setError(failure instanceof Error ? failure.message : "导出备份失败");
                  } finally {
                    setCryptoBusy(false);
                  }
                }}
              >
                {exportPassword.length > 0 ? "加密导出备份" : "导出备份 JSON"}
              </button>
              <input
                ref={backupInputRef}
                type="file"
                accept=".json,application/json"
                hidden
                onChange={async e => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file) return;
                  try {
                    const text = await file.text();
                    if (isEncryptedBackup(text)) {
                      setPendingEncryptedImport({ name: file.name, raw: text });
                      setImportPassword("");
                      setError("");
                      setFeedback(`检测到加密备份「${file.name}」，请输入密码解密后恢复`);
                      return;
                    }
                    const parsed = JSON.parse(text) as unknown;
                    if (
                      !parsed ||
                      typeof parsed !== "object" ||
                      Array.isArray(parsed) ||
                      (!("subscriptions" in parsed) && !("rules" in parsed))
                    ) {
                      throw new Error("备份文件不是有效的 RelayDesk 工作区 JSON");
                    }
                    const restored = deserializeWorkspace(text);
                    setRestorePreview(restored);
                    setPendingEncryptedImport(undefined);
                    setError("");
                    setFeedback('备份已读取，请检查恢复预览后确认');
                  } catch (failure) {
                    setError(failure instanceof Error ? failure.message : "导入备份失败，请确认文件格式");
                  }
                }}
              />
              <button
                type="button"
                className="mini-btn is-primary"
                disabled={!ready || busy || running || cryptoBusy}
                onClick={() => backupInputRef.current?.click()}
              >
                从备份恢复
              </button>
            </div>
            {pendingEncryptedImport && (
              <form
                className="rule-form"
                style={{ margin: 0 }}
                onSubmit={async e => {
                  e.preventDefault();
                  setCryptoBusy(true);
                  setError("");
                  try {
                    const plain = await decryptBackup(pendingEncryptedImport.raw, importPassword);
                    const restored = deserializeWorkspace(plain);
                    setRestorePreview(restored);
                    setPendingEncryptedImport(undefined);
                    setImportPassword("");
                    setFeedback('解密与迁移检查通过，请检查恢复预览后确认');
                  } catch (failure) {
                    setError(failure instanceof Error ? failure.message : "解密备份失败");
                  } finally {
                    setCryptoBusy(false);
                  }
                }}
              >
                <input
                  type="password"
                  aria-label="解密备份密码"
                  placeholder={`输入「${pendingEncryptedImport.name}」的解密密码`}
                  value={importPassword}
                  disabled={cryptoBusy}
                  onChange={e => setImportPassword(e.target.value)}
                />
                <button type="submit" className="mini-btn is-primary" disabled={cryptoBusy || !importPassword}>
                  解密并恢复
                </button>
                <button
                  type="button"
                  className="mini-btn"
                  disabled={cryptoBusy}
                  onClick={() => {
                    setPendingEncryptedImport(undefined);
                    setImportPassword("");
                  }}
                >
                  取消
                </button>
              </form>
            )}
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>关于与开源</h2>
          <button
            type="button"
            className="mini-btn"
            disabled={!isTauri() || updater.checking || updater.installing}
            onClick={() => void updater.checkForUpdate(false)}
          >
            {updater.checking ? "检查中…" : "检查更新"}
          </button>
        </div>
        {updater.lastResult && (
          <div
            className={`notice ${updater.lastResult.status === "failed" ? "is-error" : ""}`}
            role="status"
            style={{ marginBottom: 12, display: "grid", gap: 8 }}
          >
            <div className="update-card-head">
              <span>{updater.lastResult.message}</span>
              <div className="update-card-actions">
                {updater.lastResult.status === "failed" && updater.lastResult.installerPath && (
                  <button type="button" className="mini-btn is-primary" onClick={() => void updater.openDownloadedUpdate()}>
                    定位下载文件
                  </button>
                )}
                {updater.lastResult.logPath && (
                  <button type="button" className="mini-btn" onClick={() => void updater.openUpdateLog()}>
                    查看日志
                  </button>
                )}
                <button type="button" className="mini-btn" onClick={() => void updater.dismissLastResult()}>
                  关闭提示
                </button>
              </div>
            </div>
            {updater.lastResult.failureStage && <small>阶段：{updater.lastResult.failureStage}</small>}
            {updater.lastResult.rollbackPath && <div style={{ overflowWrap: 'anywhere' }}>
              <small>退出应用后可运行恢复脚本：</small><code>{updater.lastResult.rollbackPath}</code>
            </div>}
          </div>
        )}
        {updater.feedback && <div className="notice" role="status" style={{ marginBottom: 12 }}>{updater.feedback}</div>}
        {updater.error && (
          <div className="notice is-error" role="alert" style={{ marginBottom: 12, display: "grid", gap: 8 }}>
            <div className="update-card-head">
              <span>{updater.error}</span>
              <div className="update-card-actions">
                {updater.info?.hasUpdate && updater.info.downloadUrl && !updater.installing && (
                  <button type="button" className="mini-btn is-primary" onClick={() => void updater.startUpdate()}>
                    重试更新
                  </button>
                )}
                {updater.info?.hasUpdate && (
                  <button type="button" className="mini-btn" onClick={() => void updater.openReleasePage(true)}>
                    镜像页下载
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
        {updater.info?.hasUpdate && (() => {
          const info = updater.info;
          const summary = parseReleaseSummary(info.notes);
          const selectedRoute = updateRouteOptions.find(opt => opt.value === updater.routeMode);
          const progress = updater.progress;
          const pct = progress ? progressPercent(progress) : null;
          const speed = progress ? formatSpeed(progress.speedBps) : "";
          const eta = progress ? formatEta(progress.downloaded, progress.total, progress.speedBps) : null;
          return (
            <div className="update-card is-available" role="status">
              <div className="update-card-head">
                <div className="update-card-meta">
                  <strong>发现新版本 v{info.latest}（当前 v{info.current}）</strong>
                  <span className="tag">{installKindLabel(info.installKind)}</span>
                  {info.assetSize ? <span className="tag">{formatBytes(info.assetSize)}</span> : null}
                  {info.expectedSha256 && <span className="tag is-good">SHA-256 校验</span>}
                  {info.cachedReady && <span className="tag is-good">本地已缓存</span>}
                  {info.proxyActive && <span className="tag">代理可用</span>}
                </div>
                <div className="update-card-actions">
                  <select
                    aria-label="更新下载线路"
                    className="update-route-select"
                    value={updater.routeMode}
                    disabled={updater.installing}
                    onChange={e => updater.setRouteMode(e.target.value as UpdateRouteMode)}
                  >
                    {updateRouteOptions.map(opt => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                  {updater.installing && updater.progress?.canCancel !== false ? (
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={updater.cancelling}
                      onClick={() => void updater.cancelUpdate()}
                    >
                      {updater.cancelling ? "正在取消…" : "取消更新"}
                    </button>
                  ) : !updater.installing ? (
                    info.downloadUrl && (
                      <button
                        type="button"
                        className="mini-btn is-primary"
                        onClick={() => void updater.startUpdate()}
                      >
                        {info.cachedReady ? "校验并立即安装" : "一键下载并更新"}
                      </button>
                    )
                  ) : <span role="status">安装交接中</span>}
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={updater.installing}
                    onClick={() => void updater.openReleasePage(false)}
                  >
                    浏览器下载
                  </button>
                </div>
              </div>
              {selectedRoute && <div className="update-progress-note">{selectedRoute.hint}</div>}
              {summary.length > 0 && (
                <ul className="update-notes-list">
                  {summary.map((line, idx) => (
                    <li key={idx}>{line}</li>
                  ))}
                </ul>
              )}
              {updater.installing && progress && (
                <div className="probe-progress" style={{ marginBottom: 0 }}>
                  <div className="update-progress-meta">
                    <span>{stageLabel(progress)}</span>
                    <span>
                      {formatBytes(progress.downloaded)}
                      {progress.total ? ` / ${formatBytes(progress.total)}` : ""}
                      {pct != null ? ` (${pct}%)` : ""}
                      {speed ? ` · ${speed}` : ""}
                      {eta ? ` · 剩余 ${eta}` : ""}
                    </span>
                  </div>
                  <div className="probe-progress-track">
                    <div
                      className={`probe-progress-fill${pct == null ? " is-indeterminate" : ""}`}
                      style={pct == null ? undefined : { width: `${pct}%` }}
                    />
                  </div>
                  {progress.message && <div className="update-progress-note">{progress.message}</div>}
                </div>
              )}
            </div>
          );
        })()}
        <div className="setting-item">
          <div className="setting-label">
            <strong>作者</strong>
            <small>Bailan233</small>
          </div>
          <span className="tag">MIT License</span>
        </div>
        <div className="setting-item">
          <div className="setting-label">
            <strong>开源地址</strong>
            <small>https://github.com/Bailan766/RelayDesk</small>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              className="mini-btn"
              onClick={() => {
                void navigator.clipboard.writeText("https://github.com/Bailan766/RelayDesk").then(() => {
                  setRepoCopied(true);
                  window.setTimeout(() => setRepoCopied(false), 1600);
                }).catch(() => {});
              }}
            >
              {repoCopied ? "已复制地址" : "复制地址"}
            </button>
            <button
              type="button"
              className="mini-btn is-primary"
              disabled={!isTauri()}
              onClick={() => void invoke("open_project_repo").catch(() => setError("无法打开项目主页"))}
            >
              打开 GitHub
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}

function FixedPortSetting({ value, disabled, onChange }: {
  value: number | null;
  disabled: boolean;
  onChange: (port: number | null) => Promise<void>;
}) {
  const [port, setPort] = useState(value == null ? "" : String(value));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const isUnchanged = port.trim() === (value == null ? "" : String(value));
  return <form className="rule-form" onSubmit={event => {
    event.preventDefault();
    const input = port.trim();
    const number = input ? Number(input) : null;
    if (number != null && (!/^\d{1,5}$/.test(input) || number < 1024 || number > 65535)) {
      setError("端口须为 1024 至 65535 的整数");
      return;
    }
    setError("");
    setSaving(true);
    void onChange(number).finally(() => setSaving(false));
  }}>
    <label className="port-setting"><span>本地 HTTP / SOCKS5 端口</span>
      <input inputMode="numeric" value={port} disabled={disabled || saving} placeholder="默认 17890"
        aria-describedby="proxy-port-note" onChange={event => { setPort(event.target.value); setError(""); }} />
    </label>
    <button className="mini-btn is-primary" disabled={disabled || saving || isUnchanged}>保存端口</button>
    <p className="rule-hint port-setting-note" id="proxy-port-note">留空固定优先 17890（被占自动顺延），避免重启或重连后终端与 IDE 端口失联。</p>
    {error && <span className="error" role="alert">{error}</span>}
  </form>;
}
