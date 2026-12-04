use crate::{supervisor::Link, ProxyState};
use serde::Serialize;
use std::{
    collections::HashMap,
    future::Future,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::Manager;
use tokio::sync::Notify;

#[tauri::command]
pub async fn provider_observations(
    state: tauri::State<'_, ProxyState>,
) -> Result<Vec<serde_json::Value>, String> {
    let link = state.live()?.ok_or("请先连接代理")?;
    let (rules, proxies) = tokio::join!(
        link.controller.provider_observations("rules"),
        link.controller.provider_observations("proxies")
    );
    if !state.live()?.is_some_and(|a| {
        a.id == link.id
            && a.generation == link.generation
            && a.route_revision == link.route_revision
    }) {
        return Err("会话已变化".into());
    }
    let mut rows = Vec::new();
    for (kind, result) in [("rules", rules), ("proxies", proxies)] {
        match result { Ok(list)=>rows.extend(list),Err(error)=>rows.push(serde_json::json!({"name":"内核接口","kind":kind,"state":"unknown","lastSuccess":null,"error":error})) }
    }
    Ok(rows)
}

#[derive(Default)]
struct Task {
    cancelled: AtomicBool,
    notify: Notify,
}
#[derive(Default)]
pub struct DiagnosticsState {
    tasks: Mutex<HashMap<String, Arc<Task>>>,
}
impl DiagnosticsState {
    pub async fn run<T>(
        &self,
        id: String,
        future: impl Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        if uuid::Uuid::parse_str(&id).is_err() {
            return Err("任务标识无效".into());
        }
        let task = Arc::new(Task::default());
        {
            let mut map = self.tasks.lock().map_err(|_| "诊断任务不可用")?;
            if map.len() >= 4 || map.contains_key(&id) {
                return Err("任务已达上限或重复".into());
            }
            map.insert(id.clone(), task.clone());
        }
        let _guard = TaskGuard { state: self, id };
        tokio::select! {
            _=task.notify.notified()=>Err("诊断已取消".into()),
            result=tokio::time::timeout(Duration::from_secs(20),future)=>result.map_err(|_|"诊断超时".to_string())?,
        }
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Layer {
    name: &'static str,
    ok: bool,
    milliseconds: u128,
    path: String,
    detail: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    task_id: String,
    session_id: String,
    evidence: &'static str,
    layers: Vec<Layer>,
    failure_stage: Option<&'static str>,
}
struct TaskGuard<'a> {
    state: &'a DiagnosticsState,
    id: String,
}
impl Drop for TaskGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut map) = self.state.tasks.lock() {
            map.remove(&self.id);
        }
    }
}

#[tauri::command]
pub fn cancel_network_diagnostics(task_id: String, state: tauri::State<'_, DiagnosticsState>) {
    if let Ok(tasks) = state.tasks.lock() {
        if let Some(task) = tasks.get(&task_id) {
            task.cancelled.store(true, Ordering::Release);
            task.notify.notify_one();
        }
    }
}
fn current(app: &tauri::AppHandle, link: &Link) -> bool {
    app.state::<ProxyState>()
        .live()
        .ok()
        .flatten()
        .is_some_and(|a| {
            a.id == link.id
                && a.generation == link.generation
                && a.route_revision == link.route_revision
        })
}
async fn layer(
    app: &tauri::AppHandle,
    link: &Link,
    task: &Task,
    name: &'static str,
    path: String,
    work: impl Future<Output = Result<String, String>>,
) -> Result<Layer, String> {
    if task.cancelled.load(Ordering::Acquire) || !current(app, link) {
        return Err("诊断已取消或会话已变化".into());
    }
    let started = Instant::now();
    let result = tokio::select! {
        _ = task.notify.notified() => return Err("诊断已取消".into()),
        result = tokio::time::timeout(Duration::from_secs(10), work) => result.unwrap_or_else(|_|Err("该层检查超时".into())),
    };
    if task.cancelled.load(Ordering::Acquire) || !current(app, link) {
        return Err("诊断结果属于旧会话，已丢弃".into());
    }
    Ok(Layer {
        name,
        ok: result.is_ok(),
        milliseconds: started.elapsed().as_millis(),
        path,
        detail: result.unwrap_or_else(|e| e),
    })
}
async fn request(url: &str, proxy: Option<u16>) -> Result<String, String> {
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none());
    if let Some(port) = proxy {
        builder = builder.proxy(
            reqwest::Proxy::all(format!("http://127.0.0.1:{port}")).map_err(|_| "代理地址无效")?,
        );
    }
    let response = builder
        .build()
        .map_err(|_| "请求初始化失败")?
        .get(url)
        .send()
        .await
        .map_err(|_| "请求失败或超时")?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status().as_u16()));
    }
    Ok(format!("HTTP {}", response.status().as_u16()))
}

#[tauri::command]
pub async fn run_network_diagnostics(
    task_id: String,
    session_id: String,
    target: String,
    app: tauri::AppHandle,
    state: tauri::State<'_, DiagnosticsState>,
) -> Result<Report, String> {
    if uuid::Uuid::parse_str(&task_id).is_err() {
        return Err("任务标识无效".into());
    }
    let target = url::Url::parse(&target).map_err(|_| "目标地址无效")?;
    if !matches!(target.scheme(), "http" | "https")
        || !target.username().is_empty()
        || target.password().is_some()
    {
        return Err("需要不含认证信息的 HTTP(S) 目标地址".into());
    }
    let link = app.state::<ProxyState>().live()?.ok_or("请先连接代理")?;
    let identity = format!("{}:{}:{}", link.id, link.generation, link.route_revision);
    if session_id != identity {
        return Err("会话已变化，请重试".into());
    }
    let task = Arc::new(Task::default());
    {
        let mut tasks = state.tasks.lock().map_err(|_| "诊断任务不可用")?;
        if tasks.len() >= 4 || tasks.contains_key(&task_id) {
            return Err("诊断任务已达上限或重复".into());
        }
        tasks.insert(task_id.clone(), task.clone());
    }
    let _guard = TaskGuard {
        state: &state,
        id: task_id.clone(),
    };
    let mut layers = Vec::new();
    layers.push(
        layer(
            &app,
            &link,
            &task,
            "listener",
            format!("127.0.0.1:{}", link.port),
            async {
                tokio::net::TcpStream::connect(("127.0.0.1", link.port))
                    .await
                    .map(|_| "本地入口接受 TCP 连接".into())
                    .map_err(|_| "本地入口拒绝连接".into())
            },
        )
        .await?,
    );
    let host = target.host_str().ok_or("目标域名为空")?;
    layers.push(
        layer(
            &app,
            &link,
            &task,
            "dns",
            "系统解析；TUN 开启时受系统路由影响".into(),
            async {
                let addresses = tokio::net::lookup_host((host, 443))
                    .await
                    .map_err(|_| "系统 DNS 解析失败")?;
                let values: Vec<_> = addresses.map(|a| a.ip().to_string()).take(16).collect();
                if values.is_empty() {
                    Err("系统 DNS 无记录".into())
                } else {
                    Ok(values.join(", "))
                }
            },
        )
        .await?,
    );
    layers.push(
        layer(
            &app,
            &link,
            &task,
            "proxy_request",
            "本地 HTTP 代理 → 固定连通性检查地址".into(),
            request("https://www.gstatic.com/generate_204", Some(link.port)),
        )
        .await?,
    );
    layers.push(
        layer(
            &app,
            &link,
            &task,
            "target_service",
            "本地 HTTP 代理 → 指定目标；不代表其他目标路由".into(),
            request(target.as_str(), Some(link.port)),
        )
        .await?,
    );
    layers.push(
        layer(
            &app,
            &link,
            &task,
            "takeover",
            "Windows 系统接管状态".into(),
            async {
                match app
                    .state::<ProxyState>()
                    .active_dns_context()
                    .map(|v| v.1)
                    .as_deref()
                {
                    Some("local") => Ok("本地端口模式，无系统接管".into()),
                    Some("system") if crate::system_proxy::is_port_active(link.port) => {
                        Ok("系统代理指向本次入口".into())
                    }
                    Some("system") => Err("系统代理已被改写".into()),
                    Some("tun") => Ok("TUN 会话入口就绪；全局流量捕获需实际连接观测确认".into()),
                    _ => Err("接管状态未知".into()),
                }
            },
        )
        .await?,
    );
    let failure_stage = layers.iter().find(|l| !l.ok).map(|l| l.name);
    Ok(Report {
        task_id,
        session_id: identity,
        evidence: "整体连通性检查",
        layers,
        failure_stage,
    })
}
