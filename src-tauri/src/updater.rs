use crate::ProxyState;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{Emitter, Manager};
use tokio::sync::Notify;

const OFFICIAL_RELEASE_API: &str =
    "https://api.github.com/repos/Bailan766/RelayDesk/releases/latest";
const OFFICIAL_RELEASE_URL: &str = "https://github.com/Bailan766/RelayDesk/releases";
const OFFICIAL_DOWNLOAD_PREFIX: &str = "https://github.com/Bailan766/RelayDesk/releases/download/";
const MIRROR_PREFIXES: &[(&str, &str)] = &[
    ("gh-proxy.com", "https://gh-proxy.com/"),
    ("gh-proxy.org", "https://gh-proxy.org/"),
    ("ghfast.top", "https://ghfast.top/"),
];
const MIRROR_API_ENDPOINTS: &[&str] = &[
    "https://gh-proxy.com/https://api.github.com/repos/Bailan766/RelayDesk/releases/latest",
    "https://gh-proxy.org/https://api.github.com/repos/Bailan766/RelayDesk/releases/latest",
    "https://ghfast.top/https://api.github.com/repos/Bailan766/RelayDesk/releases/latest",
];

const MAX_UPDATE_PACKAGE_BYTES: u64 = 160 * 1024 * 1024;
const MIN_UPDATE_PACKAGE_BYTES: u64 = 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const HEADER_TIMEOUT: Duration = Duration::from_secs(18);
const CHUNK_IDLE_TIMEOUT: Duration = Duration::from_secs(18);
const PROBE_TIMEOUT: Duration = Duration::from_secs(4);
const SLOW_CHECK_AFTER: Duration = Duration::from_secs(8);
const SLOW_SPEED_THRESHOLD_BPS: f64 = 48.0 * 1024.0;
const SLOW_SUSTAINED_DURATION: Duration = Duration::from_secs(8);
const SLOW_REMAINING_THRESHOLD_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Default)]
pub struct UpdaterState {
    in_progress: AtomicBool,
    cancelled: AtomicBool,
    cancel_notify: Notify,
    last_downloaded_path: Mutex<Option<PathBuf>>,
    task_id: Mutex<String>,
    can_cancel: AtomicBool,
}

impl UpdaterState {
    fn try_begin(&self) -> Result<UpdateRunGuard<'_>, String> {
        if self.in_progress.swap(true, Ordering::AcqRel) {
            return Err("已有更新任务正在进行中".into());
        }
        self.cancelled.store(false, Ordering::Release);
        self.can_cancel.store(true, Ordering::Release);
        *self.task_id.lock().map_err(|_| "更新任务不可用")? = uuid::Uuid::new_v4().to_string();
        Ok(UpdateRunGuard(self))
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.cancel_notify.notify_waiters();
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    async fn wait_cancelled(&self) {
        loop {
            let notified = self.cancel_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }

    fn set_last_downloaded(&self, path: Option<PathBuf>) {
        if let Ok(mut guard) = self.last_downloaded_path.lock() {
            *guard = path;
        }
    }

    fn last_downloaded(&self) -> Option<PathBuf> {
        self.last_downloaded_path
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
    }
}

struct UpdateRunGuard<'a>(&'a UpdaterState);

impl Drop for UpdateRunGuard<'_> {
    fn drop(&mut self) {
        self.0.in_progress.store(false, Ordering::Release);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InstallKind {
    Installer,
    Portable,
}

impl InstallKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Installer => "installer",
            Self::Portable => "portable",
        }
    }

    fn from_opt(raw: Option<&str>) -> Option<Self> {
        match raw.map(str::trim) {
            Some("installer") => Some(Self::Installer),
            Some("portable") => Some(Self::Portable),
            _ => None,
        }
    }

    fn suffix(self) -> &'static str {
        match self {
            Self::Installer => "-setup.exe",
            Self::Portable => "-portable.zip",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UpdateRouteMode {
    Auto,
    Proxy,
    Direct,
    Mirror,
}

impl UpdateRouteMode {
    fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim) {
            Some("proxy") => Self::Proxy,
            Some("direct") => Self::Direct,
            Some("mirror") => Self::Mirror,
            _ => Self::Auto,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct RouteCandidate {
    label: String,
    url: String,
    proxy_port: Option<u16>,
}

#[derive(serde::Deserialize, Clone, Debug)]
struct ReleaseAsset {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    digest: Option<String>,
    #[serde(default)]
    size: Option<u64>,
}

#[derive(serde::Deserialize)]
struct LatestRelease {
    tag_name: String,
    html_url: String,
    body: Option<String>,
    #[serde(default)]
    assets: Vec<ReleaseAsset>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateInfo {
    current: String,
    latest: String,
    has_update: bool,
    install_kind: &'static str,
    release_url: String,
    download_url: Option<String>,
    mirror_download_url: Option<String>,
    expected_sha256: Option<String>,
    asset_size: Option<u64>,
    cached_ready: bool,
    proxy_active: bool,
    notes: String,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadProgress {
    task_id: String,
    can_cancel: bool,
    downloaded: u64,
    total: Option<u64>,
    speed_bps: u64,
    stage: &'static str,
    route_label: String,
    message: Option<String>,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastUpdateResult {
    status: String,
    target_version: String,
    message: String,
    #[serde(default)]
    exit_code: Option<i32>,
    #[serde(default)]
    installer_path: Option<String>,
    #[serde(default)]
    log_path: Option<String>,
    #[serde(default)]
    timestamp: u64,
    #[serde(default)]
    failure_stage: Option<String>,
    #[serde(default)]
    recovery_path: Option<String>,
    #[serde(default)]
    rollback_path: Option<String>,
}

#[tauri::command]
pub fn confirm_update_startup() -> Result<(), String> {
    let Ok(receipt) = std::env::var("RELAYDESK_STARTUP_RECEIPT") else {
        return Ok(());
    };
    let nonce = std::env::var("RELAYDESK_STARTUP_NONCE").map_err(|_| "缺少启动回执标识")?;
    let version = std::env::var("RELAYDESK_STARTUP_VERSION").map_err(|_| "缺少目标版本")?;
    if version != env!("CARGO_PKG_VERSION") {
        return Err("实际版本与目标版本不一致".into());
    }
    let data = serde_json::json!({ "nonce": nonce, "version": version,
        "exe": std::env::current_exe().map_err(|_| "无法确认应用路径")? });
    let tmp = PathBuf::from(format!("{receipt}.tmp"));
    fs::write(
        &tmp,
        serde_json::to_vec(&data).map_err(|_| "无法编码启动回执")?,
    )
    .map_err(|_| "无法写入启动回执")?;
    fs::rename(tmp, receipt).map_err(|_| "无法提交启动回执".into())
}

pub fn parse_semver(tag: &str) -> Option<(u64, u64, u64)> {
    let trimmed = tag.trim().trim_start_matches(['v', 'V']);
    if trimmed.contains('-') {
        return None;
    }
    let mut parts = trimmed.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

pub fn extract_sha256_digest(raw: Option<&str>) -> Option<String> {
    let hex = raw?.trim().strip_prefix("sha256:")?.trim();
    if hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(hex.to_ascii_lowercase())
    } else {
        None
    }
}

fn normalize_sha256(raw: Option<String>) -> Result<Option<String>, String> {
    match raw {
        Some(value) => {
            let trimmed = value
                .trim()
                .strip_prefix("sha256:")
                .unwrap_or(value.trim())
                .trim()
                .to_ascii_lowercase();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err("安装包的 SHA-256 摘要格式无效".into());
            }
            Ok(Some(trimmed))
        }
        None => Ok(None),
    }
}

pub fn detect_install_kind(dir: &Path) -> InstallKind {
    if dir.join("uninstall.exe").is_file() || dir.join("network-recovery-v1.txt").is_file() {
        InstallKind::Installer
    } else if dir.join("RELAYDESK-LICENSE.txt").is_file() {
        InstallKind::Portable
    } else {
        InstallKind::Installer
    }
}

fn current_install_dir_and_kind() -> (PathBuf, InstallKind) {
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("relaydesk.exe"));
    let dir = exe
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    let kind = detect_install_kind(&dir);
    (exe, kind)
}

fn select_release_asset(assets: &[ReleaseAsset], kind: InstallKind) -> Option<&ReleaseAsset> {
    let preferred_suffix = kind.suffix();
    assets.iter().find(|asset| {
        asset.name.ends_with(preferred_suffix)
            && asset
                .browser_download_url
                .starts_with(OFFICIAL_DOWNLOAD_PREFIX)
    })
}

fn validate_official_download_url(url: &str, kind: InstallKind) -> Result<(), String> {
    if !url.starts_with(OFFICIAL_DOWNLOAD_PREFIX) || !url.ends_with(kind.suffix()) {
        return Err("非官方更新包下载地址，已拒绝下载".into());
    }
    Ok(())
}

fn is_allowed_release_url(url: &str) -> bool {
    if url.starts_with(OFFICIAL_RELEASE_URL) {
        return true;
    }
    MIRROR_PREFIXES.iter().any(|(_, prefix)| {
        url.strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with(OFFICIAL_RELEASE_URL))
    })
}

fn parse_content_range_start_and_total(header_val: &str) -> Option<(u64, u64)> {
    let rest = header_val.trim().strip_prefix("bytes ")?;
    let (range_part, total_part) = rest.split_once('/')?;
    let (start_part, end_part) = range_part.split_once('-')?;
    let end = end_part.trim().parse::<u64>().ok()?;
    let start = start_part.trim().parse::<u64>().ok()?;
    let total = total_part.trim().parse::<u64>().ok()?;
    if start > end || end >= total {
        return None;
    }
    Some((start, total))
}

fn is_valid_magic_header(header: &[u8], kind: InstallKind) -> bool {
    match kind {
        InstallKind::Installer => header.len() >= 2 && header[..2] == *b"MZ",
        InstallKind::Portable => header.len() >= 4 && header[..4] == *b"PK\x03\x04",
    }
}

fn sanitize_version_token(version: &str) -> String {
    let cleaned: String = version
        .trim()
        .trim_start_matches(['v', 'V'])
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '.' || *ch == '_')
        .take(24)
        .collect();
    if cleaned.is_empty() {
        "latest".to_owned()
    } else {
        cleaned
    }
}

fn cache_file_paths(
    dir: &Path,
    version: &str,
    sha256: Option<&str>,
    kind: InstallKind,
) -> (PathBuf, PathBuf) {
    let ver = sanitize_version_token(version);
    let digest_tag = sha256
        .and_then(|s| s.get(..12))
        .unwrap_or("unverified")
        .to_ascii_lowercase();
    let stem = format!("RelayDesk-update-{ver}-{digest_tag}");
    let part = dir.join(format!("{stem}.part"));
    let final_path = dir.join(format!("{stem}{}", kind.suffix()));
    (part, final_path)
}

fn app_base_dir(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(dir) = app.path().app_local_data_dir() {
        let _ = fs::create_dir_all(&dir);
        return dir;
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let dir = PathBuf::from(local).join("RelayDesk");
        let _ = fs::create_dir_all(&dir);
        return dir;
    }
    std::env::temp_dir().join("RelayDesk")
}

fn updates_dir(app: &tauri::AppHandle) -> PathBuf {
    let dir = app_base_dir(app).join("updates");
    let _ = fs::create_dir_all(&dir);
    dir
}

fn update_result_path(app: &tauri::AppHandle) -> PathBuf {
    app_base_dir(app).join("update-result.json")
}

fn update_log_path() -> PathBuf {
    crate::logs::log_dir()
        .map(|dir| dir.join("updater.log"))
        .unwrap_or_else(|| std::env::temp_dir().join("RelayDesk-updater.log"))
}

fn cleanup_stale_update_files(dir: &Path, keep_part: &Path, keep_final: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path == keep_part || path == keep_final {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with("RelayDesk-update-")
            && (name.ends_with(".part")
                || name.ends_with(".tmp")
                || name.ends_with("-setup.exe")
                || name.ends_with("-portable.zip"))
        {
            let _ = fs::remove_file(&path);
        }
    }
}

fn verify_file_integrity(
    path: &Path,
    kind: InstallKind,
    expected_sha256: Option<&str>,
    expected_size: Option<u64>,
) -> Result<(u64, bool), String> {
    let mut file = fs::File::open(path).map_err(|_| "无法读取已下载的更新文件".to_string())?;
    let len = file
        .metadata()
        .map_err(|_| "无法读取更新文件大小".to_string())?
        .len();
    if !(MIN_UPDATE_PACKAGE_BYTES..=MAX_UPDATE_PACKAGE_BYTES).contains(&len) {
        return Err("更新文件体积异常，已中止安装".into());
    }
    if let Some(expected_len) = expected_size {
        if expected_len >= MIN_UPDATE_PACKAGE_BYTES && len != expected_len {
            return Err(format!(
                "更新文件不完整（已下载 {len} 字节，预期 {expected_len} 字节）"
            ));
        }
    }

    let mut hasher = Sha256::new();
    let mut header = [0u8; 4];
    let mut header_len = 0usize;
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|_| "校验更新文件时读取失败".to_string())?;
        if n == 0 {
            break;
        }
        if header_len < 4 {
            let need = (4 - header_len).min(n);
            header[header_len..header_len + need].copy_from_slice(&buf[..need]);
            header_len += need;
        }
        hasher.update(&buf[..n]);
    }

    if !is_valid_magic_header(&header[..header_len], kind) {
        return Err(match kind {
            InstallKind::Installer => "下载内容不是有效的 Windows 安装程序".into(),
            InstallKind::Portable => "下载内容不是有效的便携版 ZIP 压缩包".into(),
        });
    }

    let actual_hex: String = hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let verified = match expected_sha256 {
        Some(expected) => {
            if actual_hex != expected {
                return Err("更新包 SHA-256 校验未通过，文件可能已损坏，已中止安装".into());
            }
            true
        }
        None => false,
    };

    Ok((len, verified))
}

fn build_route_candidates(
    official_url: &str,
    mode: UpdateRouteMode,
    proxy_port: Option<u16>,
    has_sha256: bool,
) -> Result<Vec<RouteCandidate>, String> {
    let mut routes = Vec::new();
    let proxy_route = proxy_port.map(|port| RouteCandidate {
        label: "当前代理 (GitHub 官方)".into(),
        url: official_url.to_owned(),
        proxy_port: Some(port),
    });
    let direct_route = RouteCandidate {
        label: "GitHub 官方直连".into(),
        url: official_url.to_owned(),
        proxy_port: None,
    };
    let mirror_routes: Vec<RouteCandidate> = MIRROR_PREFIXES
        .iter()
        .map(|(name, prefix)| RouteCandidate {
            label: format!("国内镜像 ({name})"),
            url: format!("{prefix}{official_url}"),
            proxy_port: None,
        })
        .collect();

    match mode {
        UpdateRouteMode::Proxy => {
            let Some(route) = proxy_route else {
                return Err(
                    "当前未连接代理，无法使用代理路线，请切换为「智能择优」或先连接代理".into(),
                );
            };
            routes.push(route);
        }
        UpdateRouteMode::Direct => {
            routes.push(direct_route);
        }
        UpdateRouteMode::Mirror => {
            if !has_sha256 {
                return Err("当前版本缺少官方 SHA-256 校验值，已拒绝从第三方镜像下载".into());
            }
            routes.extend(mirror_routes);
        }
        UpdateRouteMode::Auto => {
            if let Some(route) = proxy_route {
                routes.push(route);
            }
            routes.push(direct_route);
            if has_sha256 {
                routes.extend(mirror_routes);
            }
        }
    }
    Ok(routes)
}

fn build_http_client(
    proxy_port: Option<u16>,
    total_timeout: Option<Duration>,
    current: &str,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(CONNECT_TIMEOUT)
        .user_agent(format!("RelayDesk/{current}"));
    if let Some(timeout) = total_timeout {
        builder = builder.timeout(timeout);
    }
    if let Some(port) = proxy_port {
        let proxy = reqwest::Proxy::all(format!("http://127.0.0.1:{port}"))
            .map_err(|_| "无法初始化代理下载客户端".to_string())?;
        builder = builder.proxy(proxy);
    }
    builder
        .build()
        .map_err(|_| "无法初始化网络下载客户端".to_string())
}

async fn order_routes_by_probe(routes: Vec<RouteCandidate>, current: &str) -> Vec<RouteCandidate> {
    if routes.len() <= 1 {
        return routes;
    }
    let mut handles = Vec::with_capacity(routes.len());
    for (idx, route) in routes.iter().cloned().enumerate() {
        let ver = current.to_owned();
        handles.push(tauri::async_runtime::spawn(async move {
            let started = Instant::now();
            let Ok(client) = build_http_client(route.proxy_port, Some(PROBE_TIMEOUT), &ver) else {
                return (idx, None);
            };
            let ok = match client
                .get(&route.url)
                .header(reqwest::header::RANGE, "bytes=0-65535")
                .send()
                .await
            {
                Ok(mut resp) if resp.status().is_success() => {
                    let mut transferred = 0;
                    while transferred < 65536 {
                        match resp.chunk().await {
                            Ok(Some(chunk)) => transferred += chunk.len(),
                            _ => break,
                        }
                    }
                    transferred >= 65536
                }
                _ => false,
            };
            if ok {
                (idx, Some(started.elapsed()))
            } else {
                (idx, None)
            }
        }));
    }

    let mut ranked: Vec<(usize, Option<Duration>)> = Vec::with_capacity(routes.len());
    for handle in handles {
        if let Ok(result) = handle.await {
            ranked.push(result);
        }
    }
    if ranked.len() != routes.len() {
        return routes;
    }
    ranked.sort_by_key(|(idx, latency)| match latency {
        Some(dur) => (0u8, dur.as_millis() as u64, *idx),
        None => (1u8, u64::MAX, *idx),
    });
    ranked
        .into_iter()
        .map(|(idx, _)| routes[idx].clone())
        .collect()
}

fn emit_progress(
    app: &tauri::AppHandle,
    downloaded: u64,
    total: Option<u64>,
    speed_bps: u64,
    stage: &'static str,
    route_label: &str,
    message: Option<String>,
) {
    let _ = app.emit(
        "update-download-progress",
        UpdateDownloadProgress {
            task_id: app
                .state::<UpdaterState>()
                .task_id
                .lock()
                .map(|s| s.clone())
                .unwrap_or_default(),
            can_cancel: app
                .state::<UpdaterState>()
                .can_cancel
                .load(Ordering::Acquire),
            downloaded,
            total,
            speed_bps,
            stage,
            route_label: route_label.to_owned(),
            message,
        },
    );
}

async fn fetch_release_json(client: &reqwest::Client, url: &str) -> Option<LatestRelease> {
    let resp = client.get(url).send().await.ok()?;
    let mut ok = resp.error_for_status().ok()?;
    let mut bytes = Vec::new();
    while let Some(chunk) = ok.chunk().await.ok()? {
        if bytes.len() + chunk.len() > 1024 * 1024 {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice::<LatestRelease>(&bytes).ok()
}

#[tauri::command]
pub async fn check_app_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, ProxyState>,
) -> Result<AppUpdateInfo, String> {
    let current = env!("CARGO_PKG_VERSION").to_owned();
    let (_, install_kind) = current_install_dir_and_kind();
    let local_port = crate::running_port(&state);

    let direct_client = build_http_client(None, Some(Duration::from_secs(8)), &current)?;
    let proxy_client = local_port.and_then(|port| {
        build_http_client(Some(port), Some(Duration::from_secs(8)), &current).ok()
    });

    let mut release: Option<LatestRelease> = None;
    if let Some(client) = &proxy_client {
        release = fetch_release_json(client, OFFICIAL_RELEASE_API).await;
    }
    if release.is_none() {
        release = fetch_release_json(&direct_client, OFFICIAL_RELEASE_API).await;
    }
    if release.is_none() {
        for endpoint in MIRROR_API_ENDPOINTS {
            if let Some(parsed) = fetch_release_json(&direct_client, endpoint).await {
                release = Some(parsed);
                break;
            }
        }
    }

    let release =
        release.ok_or_else(|| "无法从 GitHub 或镜像源检查更新，请稍后重试".to_string())?;
    let latest_clean = release
        .tag_name
        .trim()
        .trim_start_matches(['v', 'V'])
        .to_owned();
    let has_update = match (parse_semver(&current), parse_semver(&release.tag_name)) {
        (Some(cur), Some(lat)) => lat > cur,
        _ => false,
    };

    let asset = select_release_asset(&release.assets, install_kind).cloned();
    let (expected_sha256, asset_size, download_url) = if has_update {
        let manifest_url = format!(
            "{OFFICIAL_DOWNLOAD_PREFIX}{}/update-manifest.json",
            release.tag_name
        );
        let routes =
            build_route_candidates(&manifest_url, UpdateRouteMode::Auto, local_port, true)?;
        let mut verified = None;
        for route in routes {
            let client =
                build_http_client(route.proxy_port, Some(Duration::from_secs(12)), &current)?;
            if let Ok(mut response) = client.get(&route.url).send().await {
                if !response.status().is_success() {
                    continue;
                }
                let mut bytes = Vec::new();
                while let Ok(Some(chunk)) = response.chunk().await {
                    if bytes.len() + chunk.len() > 65536 {
                        bytes.clear();
                        break;
                    }
                    bytes.extend_from_slice(&chunk);
                }
                if let Ok(manifest) =
                    crate::update_manifest::verify(&bytes, include_str!("../update-public-key.hex"))
                {
                    if manifest.version == latest_clean {
                        verified = Some(manifest);
                        break;
                    }
                }
            }
        }
        let manifest = verified.ok_or("无法取得有效签名更新清单；已阻止安装")?;
        let signed = manifest
            .assets
            .iter()
            .find(|a| a.kind == install_kind.as_str())
            .ok_or("清单缺少对应发行形态")?;
        let asset = asset.ok_or("发布页缺少更新包")?;
        let url = format!(
            "{OFFICIAL_DOWNLOAD_PREFIX}{}/{}",
            release.tag_name, signed.name
        );
        if asset.name != signed.name
            || asset.size != Some(signed.size)
            || asset.browser_download_url != url
        {
            return Err("发布包与签名清单不一致".into());
        }
        (
            Some(signed.sha256.to_lowercase()),
            Some(signed.size),
            Some(url),
        )
    } else {
        (None, None, None)
    };
    let mirror_download_url = download_url
        .as_ref()
        .map(|url| format!("https://gh-proxy.com/{url}"));
    let release_url = if release.html_url.starts_with(OFFICIAL_RELEASE_URL) {
        release.html_url
    } else {
        OFFICIAL_RELEASE_URL.to_owned()
    };
    let notes = release
        .body
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .take(12)
        .collect::<Vec<_>>()
        .join("\n");

    let (_, cached_path) = cache_file_paths(
        &updates_dir(&app),
        &latest_clean,
        expected_sha256.as_deref(),
        install_kind,
    );
    let cached_ready = if has_update && cached_path.is_file() {
        let path_clone = cached_path.clone();
        let sha_clone = expected_sha256.clone();
        tauri::async_runtime::spawn_blocking(move || {
            verify_file_integrity(&path_clone, install_kind, sha_clone.as_deref(), asset_size)
                .is_ok()
        })
        .await
        .unwrap_or(false)
    } else {
        false
    };

    Ok(AppUpdateInfo {
        current,
        latest: latest_clean,
        has_update,
        install_kind: install_kind.as_str(),
        release_url,
        download_url,
        mirror_download_url,
        expected_sha256,
        asset_size,
        cached_ready,
        proxy_active: local_port.is_some(),
        notes,
    })
}

#[tauri::command]
pub fn open_release_page(url: String) -> Result<(), String> {
    if !is_allowed_release_url(&url) {
        return Err("不支持打开非官方发布地址".into());
    }
    Command::new("explorer")
        .arg(url)
        .spawn()
        .map_err(|_| "无法打开下载页面")?;
    Ok(())
}

#[tauri::command]
pub fn cancel_app_update(
    task_id: Option<String>,
    updater_state: tauri::State<'_, UpdaterState>,
) -> Result<(), String> {
    if task_id.is_some_and(|id| {
        updater_state
            .task_id
            .lock()
            .map_or(true, |current| *current != id)
    }) {
        return Err("更新任务已变化，已忽略旧取消请求".into());
    }
    if !updater_state.can_cancel.load(Ordering::Acquire) {
        return Err("安装交接已经开始，当前阶段不能取消".into());
    }
    updater_state.cancel();
    Ok(())
}

#[tauri::command]
pub fn get_last_update_result(app: tauri::AppHandle) -> Result<Option<LastUpdateResult>, String> {
    let path = update_result_path(&app);
    if !path.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path).map_err(|_| "无法读取上次更新结果")?;
    match serde_json::from_str::<LastUpdateResult>(&raw) {
        Ok(parsed) => Ok(Some(parsed)),
        Err(_) => Ok(None),
    }
}

#[tauri::command]
pub fn clear_last_update_result(app: tauri::AppHandle) -> Result<(), String> {
    let path = update_result_path(&app);
    if path.is_file() {
        let _ = fs::remove_file(path);
    }
    Ok(())
}

#[tauri::command]
pub fn open_downloaded_update(
    app: tauri::AppHandle,
    updater_state: tauri::State<'_, UpdaterState>,
) -> Result<(), String> {
    let mut candidate = updater_state
        .last_downloaded()
        .filter(|path| path.is_file());

    if candidate.is_none() {
        if let Ok(Some(last)) = get_last_update_result(app.clone()) {
            if let Some(p) = last
                .installer_path
                .map(PathBuf::from)
                .filter(|p| p.is_file())
            {
                candidate = Some(p);
            }
        }
    }

    if candidate.is_none() {
        if let Ok(entries) = fs::read_dir(updates_dir(&app)) {
            let mut newest: Option<(SystemTime, PathBuf)> = None;
            for entry in entries.flatten() {
                let path = entry.path();
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                if !(name.ends_with("-setup.exe") || name.ends_with("-portable.zip")) {
                    continue;
                }
                if let Ok(meta) = entry.metadata() {
                    if meta.len() >= MIN_UPDATE_PACKAGE_BYTES {
                        let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
                        if newest.as_ref().is_none_or(|(t, _)| mtime > *t) {
                            newest = Some((mtime, path));
                        }
                    }
                }
            }
            candidate = newest.map(|(_, p)| p);
        }
    }

    let path = candidate.ok_or_else(|| "未找到已下载的更新文件".to_string())?;
    let is_zip = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("zip"));

    if is_zip {
        Command::new("explorer")
            .arg(format!("/select,{}", path.display()))
            .spawn()
            .map_err(|_| "无法在文件管理器中定位更新压缩包")?;
    } else {
        Command::new("explorer")
            .arg(&path)
            .spawn()
            .map_err(|_| "无法启动已下载的安装程序")?;
    }
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn download_and_install_update(
    task_id: Option<String>,
    download_url: String,
    expected_sha256: Option<String>,
    route_mode: Option<String>,
    target_version: Option<String>,
    install_kind: Option<String>,
    expected_size: Option<u64>,
    app: tauri::AppHandle,
    proxy_state: tauri::State<'_, ProxyState>,
    updater_state: tauri::State<'_, UpdaterState>,
) -> Result<bool, String> {
    let _run_guard = updater_state.try_begin()?;
    if let Some(id) = task_id {
        uuid::Uuid::parse_str(&id).map_err(|_| "更新任务标识无效")?;
        *updater_state.task_id.lock().map_err(|_| "更新任务不可用")? = id;
    }

    let (relaunch_exe, detected_kind) = current_install_dir_and_kind();
    let kind = InstallKind::from_opt(install_kind.as_deref()).unwrap_or(detected_kind);
    if kind != detected_kind {
        return Err("更新包与当前安装形态不匹配".into());
    }
    // Re-fetch and verify the publisher signature here, not just in the UI check.
    let trusted = check_app_update(app.clone(), proxy_state.clone()).await?;
    if !trusted.has_update
        || trusted.download_url.as_deref() != Some(download_url.as_str())
        || trusted.expected_sha256 != expected_sha256
        || trusted.asset_size != expected_size
        || target_version.as_deref() != Some(trusted.latest.as_str())
    {
        return Err("请求参数与签名更新清单不一致，请重新检查更新".into());
    }
    validate_official_download_url(&download_url, kind)?;

    let expected = normalize_sha256(expected_sha256)?;
    let version = sanitize_version_token(target_version.as_deref().unwrap_or("latest"));
    let mode = UpdateRouteMode::parse(route_mode.as_deref());

    let dir = updates_dir(&app);
    let (part_path, final_path) = cache_file_paths(&dir, &version, expected.as_deref(), kind);
    cleanup_stale_update_files(&dir, &part_path, &final_path);
    updater_state.set_last_downloaded(None);

    let mut sha_verified = false;
    let mut final_bytes = 0u64;

    if final_path.is_file() {
        emit_progress(
            &app,
            expected_size.unwrap_or(0),
            expected_size,
            0,
            "verifying",
            "本地缓存",
            Some("检测到已下载安装包，正在校验完整性…".into()),
        );
        let p = final_path.clone();
        let exp = expected.clone();
        if let Ok((size, verified)) = tauri::async_runtime::spawn_blocking(move || {
            verify_file_integrity(&p, kind, exp.as_deref(), expected_size)
        })
        .await
        .unwrap_or_else(|_| Err("校验失败".into()))
        {
            sha_verified = verified;
            final_bytes = size;
            updater_state.set_last_downloaded(Some(final_path.clone()));
        } else {
            let _ = fs::remove_file(&final_path);
        }
    }

    if final_bytes == 0 {
        let current = env!("CARGO_PKG_VERSION");
        let proxy_port = crate::running_port(&proxy_state);
        let mut routes =
            build_route_candidates(&download_url, mode, proxy_port, expected.is_some())?;
        let auto_mode = mode == UpdateRouteMode::Auto;

        if auto_mode && routes.len() > 1 {
            emit_progress(
                &app,
                0,
                expected_size,
                0,
                "probing",
                "",
                Some("正在测速并优选最快下载线路…".into()),
            );
            routes = tokio::select! {
                _ = updater_state.wait_cancelled() => {
                    return Err("已取消更新下载".into());
                }
                probed = order_routes_by_probe(routes, current) => probed,
            };
        }

        let mut completed_download = false;
        let mut last_error = String::from("下载更新失败，请检查网络或切换下载线路");
        // Retry an anomalous response on the same route once, preserving its checkpoint.
        let total_routes = routes.len() * 2;
        for (route_idx, route) in routes
            .into_iter()
            .flat_map(|route| [route.clone(), route])
            .enumerate()
        {
            if updater_state.is_cancelled() {
                return Err("已取消更新下载".into());
            }
            let has_fallback = route_idx + 1 < total_routes;

            let mut existing_len = fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
            if let Some(exp_len) = expected_size {
                if existing_len > exp_len {
                    let _ = fs::remove_file(&part_path);
                    existing_len = 0;
                } else if exp_len >= MIN_UPDATE_PACKAGE_BYTES && existing_len == exp_len {
                    if verify_file_integrity(&part_path, kind, expected.as_deref(), expected_size)
                        .is_ok()
                    {
                        completed_download = true;
                        final_bytes = existing_len;
                        break;
                    }
                    fs::remove_file(&part_path).map_err(|_| "无法移除损坏断点")?;
                    existing_len = 0;
                }
            }

            let client = match build_http_client(route.proxy_port, None, current) {
                Ok(c) => c,
                Err(e) => {
                    last_error = e;
                    continue;
                }
            };

            emit_progress(
                &app,
                existing_len,
                expected_size,
                0,
                "downloading",
                &route.label,
                Some(if existing_len > 0 {
                    format!("正在从已保存断点继续下载（{}）…", route.label)
                } else {
                    format!("正在连接 {}…", route.label)
                }),
            );

            let mut req = client.get(&route.url);
            if existing_len > 0 {
                req = req.header(reqwest::header::RANGE, format!("bytes={existing_len}-"));
            }

            let mut response = tokio::select! {
                _ = updater_state.wait_cancelled() => {
                    return Err("已取消更新下载".into());
                }
                res = tokio::time::timeout(HEADER_TIMEOUT, req.send()) => {
                    match res {
                        Ok(Ok(resp)) => resp,
                        Ok(Err(_)) => {
                            last_error = format!("无法连接下载源：{}", route.label);
                            continue;
                        }
                        Err(_) => {
                            last_error = format!("连接下载源超时：{}", route.label);
                            continue;
                        }
                    }
                }
            };

            if response.status() == reqwest::StatusCode::RANGE_NOT_SATISFIABLE && existing_len > 0 {
                if let Ok((size, verified)) =
                    verify_file_integrity(&part_path, kind, expected.as_deref(), expected_size)
                {
                    completed_download = true;
                    final_bytes = size;
                    sha_verified = verified;
                    break;
                }
                let _ = fs::remove_file(&part_path);
                existing_len = 0;
                response = tokio::select! {
                    _ = updater_state.wait_cancelled() => {
                        return Err("已取消更新下载".into());
                    }
                    res = tokio::time::timeout(HEADER_TIMEOUT, client.get(&route.url).send()) => {
                        match res {
                            Ok(Ok(r)) => r,
                            _ => {
                                last_error = format!("重试下载源失败：{}", route.label);
                                continue;
                            }
                        }
                    }
                };
            }

            let status = response.status();
            if !status.is_success() {
                last_error = format!("{} 返回异常状态（HTTP {}）", route.label, status.as_u16());
                continue;
            }

            let content_range = response
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(parse_content_range_start_and_total);

            let action = crate::download_protocol::response_action(
                status.as_u16(),
                existing_len,
                response
                    .headers()
                    .get(reqwest::header::CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok()),
                expected_size.ok_or("签名清单缺少文件长度")?,
                response.content_length(),
            );
            if action == crate::download_protocol::ResumeAction::PreserveAndRetry {
                last_error = format!("{} 返回异常 206，已保留原断点", route.label);
                continue;
            }
            if action == crate::download_protocol::ResumeAction::Reject {
                last_error = "下载源返回非预期响应".into();
                continue;
            }
            let resume_accepted = action == crate::download_protocol::ResumeAction::Append;
            let (mut downloaded, mut file) = if resume_accepted {
                let f = OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&part_path)
                    .map_err(|_| "无法续写临时更新文件")?;
                (existing_len, f)
            } else {
                let f = OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .open(&part_path)
                    .map_err(|_| "无法创建临时更新文件")?;
                (0u64, f)
            };

            let total = expected_size.or_else(|| {
                if resume_accepted {
                    content_range.map(|(_, t)| t).or_else(|| {
                        response
                            .content_length()
                            .map(|len| downloaded.saturating_add(len))
                    })
                } else {
                    response.content_length()
                }
            });
            if total.is_some_and(|len| len > MAX_UPDATE_PACKAGE_BYTES) {
                drop(file);
                let _ = fs::remove_file(&part_path);
                return Err("更新文件体积超出安全限制，已中止下载".into());
            }

            let attempt_started = Instant::now();
            let mut last_emit = Instant::now();
            let mut speed_window_start = Instant::now();
            let mut speed_window_bytes: u64 = 0;
            let mut smoothed_speed: f64 = 0.0;
            let mut slow_since: Option<Instant> = None;
            let mut route_failed = false;

            loop {
                if updater_state.is_cancelled() {
                    let _ = file.flush();
                    return Err("已取消更新下载".into());
                }

                let chunk = tokio::select! {
                    _ = updater_state.wait_cancelled() => {
                        let _ = file.flush();
                        return Err("已取消更新下载".into());
                    }
                    res = tokio::time::timeout(CHUNK_IDLE_TIMEOUT, response.chunk()) => {
                        match res {
                            Ok(Ok(Some(bytes))) => bytes,
                            Ok(Ok(None)) => break,
                            Ok(Err(_)) => {
                                last_error = format!("{} 下载数据流中断", route.label);
                                route_failed = true;
                                break;
                            }
                            Err(_) => {
                                last_error = format!("{} 响应超时", route.label);
                                route_failed = true;
                                break;
                            }
                        }
                    }
                };

                downloaded = downloaded.saturating_add(chunk.len() as u64);
                if downloaded > MAX_UPDATE_PACKAGE_BYTES {
                    drop(file);
                    let _ = fs::remove_file(&part_path);
                    return Err("更新文件体积超出限制，已中止下载".into());
                }

                file.write_all(&chunk).map_err(|_| "写入临时更新文件失败")?;
                speed_window_bytes = speed_window_bytes.saturating_add(chunk.len() as u64);

                let window_elapsed = speed_window_start.elapsed().as_secs_f64();
                if window_elapsed >= 0.5 {
                    let instant_bps = speed_window_bytes as f64 / window_elapsed;
                    smoothed_speed = if smoothed_speed <= 0.0 {
                        instant_bps
                    } else {
                        smoothed_speed * 0.6 + instant_bps * 0.4
                    };
                    speed_window_bytes = 0;
                    speed_window_start = Instant::now();

                    let enough_remaining = total
                        .map(|t| t.saturating_sub(downloaded) > SLOW_REMAINING_THRESHOLD_BYTES)
                        .unwrap_or(true);
                    if has_fallback
                        && enough_remaining
                        && attempt_started.elapsed() >= SLOW_CHECK_AFTER
                    {
                        if smoothed_speed < SLOW_SPEED_THRESHOLD_BPS {
                            let since = *slow_since.get_or_insert_with(Instant::now);
                            if since.elapsed() >= SLOW_SUSTAINED_DURATION {
                                last_error = format!("{} 速度过慢，正在自动切换线路", route.label);
                                route_failed = true;
                                break;
                            }
                        } else {
                            slow_since = None;
                        }
                    }
                }

                if last_emit.elapsed() >= Duration::from_millis(140) {
                    last_emit = Instant::now();
                    emit_progress(
                        &app,
                        downloaded,
                        total,
                        smoothed_speed.round() as u64,
                        "downloading",
                        &route.label,
                        None,
                    );
                }
            }

            let _ = file.flush();
            drop(file);

            if !route_failed && expected_size.is_some_and(|size| downloaded < size) {
                last_error = format!("{} 提前结束传输，已保留断点", route.label);
                continue;
            }
            if !route_failed {
                match verify_file_integrity(&part_path, kind, expected.as_deref(), expected_size) {
                    Ok((size, verified)) => {
                        completed_download = true;
                        final_bytes = size;
                        sha_verified = verified;
                        break;
                    }
                    Err(err) => {
                        last_error = format!("{} 校验失败：{err}", route.label);
                        fs::remove_file(&part_path).map_err(|_| "无法移除损坏下载文件")?;
                    }
                }
            }
        }

        if !completed_download {
            return Err(last_error);
        }

        emit_progress(
            &app,
            final_bytes.max(expected_size.unwrap_or(0)),
            expected_size.or(Some(final_bytes)),
            0,
            "verifying",
            "",
            Some("正在校验安装包完整性与 SHA-256 指纹…".into()),
        );

        let part_clone = part_path.clone();
        let exp_clone = expected.clone();
        let verify_result = tauri::async_runtime::spawn_blocking(move || {
            verify_file_integrity(&part_clone, kind, exp_clone.as_deref(), expected_size)
        })
        .await
        .map_err(|_| "校验更新文件任务异常".to_string())?;

        match verify_result {
            Ok((size, verified)) => {
                final_bytes = size;
                sha_verified = verified;
            }
            Err(err) => {
                let _ = fs::remove_file(&part_path);
                return Err(err);
            }
        }

        emit_progress(
            &app,
            final_bytes,
            Some(final_bytes),
            0,
            "preparing",
            "",
            Some("校验通过，正在准备安装文件…".into()),
        );

        let _ = fs::remove_file(&final_path);
        fs::rename(&part_path, &final_path).map_err(|_| "无法准备更新安装文件")?;
        updater_state.set_last_downloaded(Some(final_path.clone()));
    }

    if updater_state.is_cancelled() {
        return Err("已取消更新下载".into());
    }

    updater_state.can_cancel.store(false, Ordering::Release);
    if updater_state.is_cancelled() {
        return Err("已取消更新，尚未开始安装".into());
    }
    emit_progress(
        &app,
        final_bytes,
        Some(final_bytes),
        0,
        "installing",
        "",
        Some("准备完成，正在退出并启动自动更新…".into()),
    );

    let install_dir = relaunch_exe
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    let result_path = update_result_path(&app);
    let log_path = update_log_path();
    let _ = fs::remove_file(&result_path);

    let stop_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || stop_app.state::<ProxyState>().stop())
        .await
        .map_err(|_| "停止代理阶段异常，已中止安装")?
        .map_err(|err| format!("网络恢复未完成，已中止安装：{err}"))?;

    #[cfg(windows)]
    {
        launch_windows_update_helper(
            &dir,
            &final_path,
            &relaunch_exe,
            &install_dir,
            &result_path,
            &log_path,
            &version,
            kind,
        )?;
        crate::release_single_instance();
        app.exit(0);
        return Ok(sha_verified);
    }

    #[cfg(not(windows))]
    {
        let _ = (dir, install_dir, result_path, log_path, sha_verified);
        Err("自动安装更新仅支持 Windows 平台".into())
    }
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn launch_windows_update_helper(
    updates_dir: &Path,
    package_path: &Path,
    relaunch_exe: &Path,
    install_dir: &Path,
    result_path: &Path,
    log_path: &Path,
    version: &str,
    kind: InstallKind,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let pid = std::process::id().to_string();
    let helper_path = updates_dir.join("updater-helper.ps1");
    let script_with_bom = format!("\u{FEFF}{}", include_str!("updater_helper.ps1"));
    fs::write(&helper_path, script_with_bom.as_bytes())
        .map_err(|_| "无法写入自动更新辅助脚本".to_string())?;

    Command::new("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(&helper_path)
        .env("RELAYDESK_PARENT_PID", &pid)
        .env("RELAYDESK_PACKAGE_PATH", package_path)
        .env("RELAYDESK_TARGET_EXE", relaunch_exe)
        .env("RELAYDESK_INSTALL_DIR", install_dir)
        .env("RELAYDESK_RESULT_PATH", result_path)
        .env("RELAYDESK_LOG_PATH", log_path)
        .env("RELAYDESK_TARGET_VERSION", version)
        .env("RELAYDESK_INSTALL_KIND", kind.as_str())
        .env(
            "RELAYDESK_DATA_DIR",
            std::env::var_os("APPDATA")
                .map(PathBuf::from)
                .unwrap_or_default()
                .join("app.relaydesk.desktop"),
        )
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|_| "无法拉起自动更新程序".to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_clean_semver_tags_and_ignores_prereleases() {
        assert_eq!(parse_semver("v1.4.0"), Some((1, 4, 0)));
        assert_eq!(parse_semver("1.3.2"), Some((1, 3, 2)));
        assert!(parse_semver("v1.8.1") > parse_semver("1.8.0"));
        assert_eq!(parse_semver("v1.4.0-beta.1"), None);
        assert_eq!(parse_semver("invalid"), None);
    }

    #[test]
    fn validates_and_normalizes_sha256_digests() {
        let valid = "sha256:7412C2DE2EBAA756FF7D416AA9485B4500B56C4F423FDA0F03925A1561E66DF3";
        let expected = "7412c2de2ebaa756ff7d416aa9485b4500b56c4f423fda0f03925a1561e66df3";
        assert_eq!(
            extract_sha256_digest(Some(valid)).as_deref(),
            Some(expected)
        );
        assert_eq!(extract_sha256_digest(Some("sha256:short")), None);
        assert_eq!(extract_sha256_digest(Some("md5:1234")), None);
        assert_eq!(extract_sha256_digest(None), None);

        assert_eq!(
            normalize_sha256(Some(valid.into())).unwrap().as_deref(),
            Some(expected)
        );
        assert_eq!(normalize_sha256(Some("  ".into())).unwrap(), None);
        assert!(normalize_sha256(Some("bad-digest".into())).is_err());
    }

    #[test]
    fn detects_installer_vs_portable_directory() {
        let base = std::env::temp_dir().join(format!(
            "relaydesk-updater-test-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let installer_dir = base.join("installer");
        let portable_dir = base.join("portable");
        let empty_dir = base.join("empty");
        fs::create_dir_all(&installer_dir).unwrap();
        fs::create_dir_all(&portable_dir).unwrap();
        fs::create_dir_all(&empty_dir).unwrap();

        fs::write(installer_dir.join("uninstall.exe"), b"").unwrap();
        fs::write(portable_dir.join("RELAYDESK-LICENSE.txt"), b"").unwrap();

        assert_eq!(detect_install_kind(&installer_dir), InstallKind::Installer);
        assert_eq!(detect_install_kind(&portable_dir), InstallKind::Portable);
        assert_eq!(detect_install_kind(&empty_dir), InstallKind::Installer);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn validates_official_urls_and_release_links() {
        let setup_url = "https://github.com/Bailan766/RelayDesk/releases/download/v1.8.1/relaydesk-windows-x64-setup.exe";
        let zip_url = "https://github.com/Bailan766/RelayDesk/releases/download/v1.8.1/relaydesk-windows-x64-portable.zip";

        assert!(validate_official_download_url(setup_url, InstallKind::Installer).is_ok());
        assert!(validate_official_download_url(zip_url, InstallKind::Portable).is_ok());
        assert!(validate_official_download_url(zip_url, InstallKind::Installer).is_err());
        assert!(validate_official_download_url(
            "https://evil.example/relaydesk-windows-x64-setup.exe",
            InstallKind::Installer
        )
        .is_err());

        assert!(is_allowed_release_url(
            "https://github.com/Bailan766/RelayDesk/releases/tag/v1.8.1"
        ));
        assert!(is_allowed_release_url(&format!(
            "https://gh-proxy.com/{setup_url}"
        )));
        assert!(!is_allowed_release_url("https://evil.example/releases"));
    }

    #[test]
    fn parses_content_range_and_magic_headers_and_cache_paths() {
        assert_eq!(
            parse_content_range_start_and_total("bytes 1024-2047/4096"),
            Some((1024, 4096))
        );
        assert_eq!(parse_content_range_start_and_total("bytes 0-1/*"), None);

        assert!(is_valid_magic_header(b"MZ\x90\x00", InstallKind::Installer));
        assert!(!is_valid_magic_header(
            b"PK\x03\x04",
            InstallKind::Installer
        ));
        assert!(is_valid_magic_header(b"PK\x03\x04", InstallKind::Portable));
        assert!(!is_valid_magic_header(b"<html>", InstallKind::Portable));

        let (part, final_path) = cache_file_paths(
            Path::new("C:/temp"),
            "v1.8.1",
            Some("7412c2de2ebaa756ff7d416aa9485b4500b56c4f423fda0f03925a1561e66df3"),
            InstallKind::Portable,
        );
        assert!(part.ends_with("RelayDesk-update-1.8.1-7412c2de2eba.part"));
        assert!(final_path.ends_with("RelayDesk-update-1.8.1-7412c2de2eba-portable.zip"));
    }

    #[test]
    fn builds_route_candidates_respecting_mode_proxy_and_sha256() {
        let url = "https://github.com/Bailan766/RelayDesk/releases/download/v1.8.1/relaydesk-windows-x64-setup.exe";

        assert!(build_route_candidates(url, UpdateRouteMode::Proxy, None, true).is_err());
        assert!(build_route_candidates(url, UpdateRouteMode::Mirror, None, false).is_err());

        let auto_with_proxy_and_sha =
            build_route_candidates(url, UpdateRouteMode::Auto, Some(17890), true).unwrap();
        assert_eq!(auto_with_proxy_and_sha.len(), 5);
        assert_eq!(auto_with_proxy_and_sha[0].proxy_port, Some(17890));
        assert_eq!(auto_with_proxy_and_sha[1].proxy_port, None);

        let auto_without_sha =
            build_route_candidates(url, UpdateRouteMode::Auto, None, false).unwrap();
        assert_eq!(auto_without_sha.len(), 1);
        assert_eq!(auto_without_sha[0].url, url);
    }
}
