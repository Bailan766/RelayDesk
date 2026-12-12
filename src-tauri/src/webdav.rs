//! WebDAV backup sync: PUT/GET of the (already password-encrypted) workspace
//! backup. Credentials come from the DPAPI secret store unless the caller
//! passes a fresh password, which is then persisted for later syncs.

use std::time::Duration;

const MAX_BACKUP_BYTES: usize = 16 * 1024 * 1024;
pub(crate) const WEBDAV_PASSWORD_SECRET: &str = "webdav-password";

fn validate_url(raw: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw).map_err(|_| "WebDAV 地址格式无效".to_string())?;
    let loopback = matches!(
        parsed.host_str(),
        Some("localhost" | "127.0.0.1" | "::1" | "[::1]")
    );
    if parsed.scheme() != "https" && !(parsed.scheme() == "http" && loopback) {
        return Err("WebDAV 必须使用 HTTPS（本机地址除外）".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("请把账号密码填在输入框，不要写进 WebDAV 地址".into());
    }
    Ok(parsed)
}

fn status_error(action: &str, status: reqwest::StatusCode) -> String {
    match status.as_u16() {
        401 | 403 => format!(
            "{action}失败：WebDAV 账号或密码不正确（HTTP {}）",
            status.as_u16()
        ),
        404 => format!("{action}失败：远端备份文件不存在（HTTP 404）"),
        507 => format!("{action}失败：WebDAV 空间不足（HTTP 507）"),
        code => format!("{action}失败：服务器返回 HTTP {code}"),
    }
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .user_agent(concat!("RelayDesk/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| "无法初始化 WebDAV 客户端".to_string())
}

fn resolve_password(app: &tauri::AppHandle, provided: Option<String>) -> Result<String, String> {
    match provided {
        Some(password) if !password.is_empty() => {
            crate::storage::set_secret_value(app, WEBDAV_PASSWORD_SECRET, &password)?;
            Ok(password)
        }
        _ => crate::storage::get_secret_value(app, WEBDAV_PASSWORD_SECRET)?
            .ok_or_else(|| "尚未保存 WebDAV 密码，请先填写后重试".to_string()),
    }
}

/// Best-effort creation of parent collections so first upload into a fresh
/// folder works on strict servers. Existing collections return 405, ignored.
async fn ensure_parents(
    client: &reqwest::Client,
    file_url: &url::Url,
    username: &str,
    password: &str,
) {
    let segments: Vec<&str> = file_url
        .path_segments()
        .map(|parts| parts.filter(|part| !part.is_empty()).collect())
        .unwrap_or_default();
    if segments.len() <= 1 {
        return;
    }
    let mut current = file_url.clone();
    current.set_path("");
    for segment in &segments[..segments.len() - 1] {
        let base = current.as_str().trim_end_matches('/').to_owned();
        let Ok(next) = url::Url::parse(&format!("{base}/{segment}/")) else {
            return;
        };
        let method = reqwest::Method::from_bytes(b"MKCOL").expect("MKCOL is a valid method");
        let _ = client
            .request(method, next.clone())
            .basic_auth(username, Some(password))
            .send()
            .await;
        current = next;
    }
}

#[tauri::command]
pub async fn webdav_upload(
    app: tauri::AppHandle,
    url: String,
    username: String,
    password: Option<String>,
    content: String,
) -> Result<(), String> {
    if content.len() > MAX_BACKUP_BYTES {
        return Err("备份内容过大，已中止上传".into());
    }
    let file_url = validate_url(&url)?;
    let username = username.trim().to_owned();
    if username.is_empty() {
        return Err("请填写 WebDAV 用户名".into());
    }
    let password = resolve_password(&app, password)?;
    let client = client()?;
    ensure_parents(&client, &file_url, &username, &password).await;
    let response = client
        .put(file_url)
        .basic_auth(&username, Some(&password))
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(content)
        .send()
        .await
        .map_err(|_| "连接 WebDAV 服务器失败，请检查地址与网络".to_string())?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err(status_error("上传备份", response.status()))
    }
}

#[tauri::command]
pub async fn webdav_download(
    app: tauri::AppHandle,
    url: String,
    username: String,
    password: Option<String>,
) -> Result<String, String> {
    let file_url = validate_url(&url)?;
    let username = username.trim().to_owned();
    if username.is_empty() {
        return Err("请填写 WebDAV 用户名".into());
    }
    let password = resolve_password(&app, password)?;
    let client = client()?;
    let mut response = client
        .get(file_url)
        .basic_auth(&username, Some(&password))
        .send()
        .await
        .map_err(|_| "连接 WebDAV 服务器失败，请检查地址与网络".to_string())?;
    if !response.status().is_success() {
        return Err(status_error("下载备份", response.status()));
    }
    if response
        .content_length()
        .is_some_and(|len| len > MAX_BACKUP_BYTES as u64)
    {
        return Err("远端备份文件过大，已中止下载".into());
    }
    let mut body: Vec<u8> = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "读取 WebDAV 备份数据中断".to_string())?
    {
        body.extend_from_slice(&chunk);
        if body.len() > MAX_BACKUP_BYTES {
            return Err("远端备份文件过大，已中止下载".into());
        }
    }
    String::from_utf8(body).map_err(|_| "远端备份不是有效的 UTF-8 文本".to_string())
}

#[cfg(test)]
mod tests {
    use super::validate_url;

    #[test]
    fn requires_https_except_loopback() {
        assert!(validate_url("https://dav.example.test/dav/backup.json").is_ok());
        assert!(validate_url("http://127.0.0.1:8080/dav/backup.json").is_ok());
        assert!(validate_url("http://dav.example.test/dav/backup.json").is_err());
        assert!(validate_url("https://user:pass@dav.example.test/backup.json").is_err());
        assert!(validate_url("not a url").is_err());
    }
}
