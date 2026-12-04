use crate::connection_state::{ConnectionPhase, ConnectionState};
use crate::{
    failover::{self, Health, Reachability},
    network,
    telemetry::{self, Controller, DnsLogEntry},
};
use serde_json::Value;
use std::{
    collections::{HashSet, VecDeque},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const RETRY_DELAYS: [Duration; 5] = [
    Duration::from_secs(1),
    Duration::from_secs(4),
    Duration::from_secs(10),
    Duration::from_secs(20),
    Duration::from_secs(30),
];
const HEALTHY_INTERVAL: Duration = Duration::from_secs(30);

#[derive(Clone)]
pub struct Plan {
    pub settings: network::CoreSettings,
    pub port: u16,
    pub mode: String,
    pub routing_mode: network::RoutingMode,
    pub recover: bool,
    pub failover: bool,
    pub fallback_groups: Vec<Vec<String>>,
    pub options: network::SessionOptions,
}

impl Plan {
    fn start(&self) -> Result<network::Session, String> {
        network::Session::start_with_options(
            self.settings.clone(),
            self.port,
            &self.mode,
            self.routing_mode,
            self.recover,
            self.options.clone(),
        )
    }

    fn selector(&self) -> Option<&Value> {
        let selector = self.settings.config.get("outbounds")?.as_array()?.first()?;
        (selector.get("type")?.as_str()? == "selector").then_some(selector)
    }

    fn selected_node(&self) -> Option<&str> {
        self.selector()?
            .get("default")?
            .as_str()
            .filter(|tag| valid_tag(tag))
    }

    fn standbys(&self, selected: &str) -> Vec<String> {
        let Some(loaded) = self
            .selector()
            .and_then(|selector| selector["outbounds"].as_array())
        else {
            return Vec::new();
        };
        let mut loaded: HashSet<_> = loaded.iter().filter_map(Value::as_str).collect();
        self.fallback_groups
            .iter()
            .find(|group| group.iter().any(|tag| tag == selected))
            .into_iter()
            .flatten()
            .filter(|tag| tag.as_str() != selected && valid_tag(tag) && loaded.remove(tag.as_str()))
            .cloned()
            .collect()
    }

    fn monitors_node(&self) -> bool {
        self.settings.core == network::Core::Singbox
            && self.failover
            && !matches!(self.routing_mode, network::RoutingMode::Direct)
    }

    fn monitors_mihomo(&self) -> bool {
        self.settings.core == network::Core::Mihomo
            && self.failover
            && !matches!(self.routing_mode, network::RoutingMode::Direct)
    }
}

fn valid_tag(tag: &str) -> bool {
    tag.strip_prefix("node-").is_some_and(|index| {
        index.parse::<usize>().is_ok_and(|value| value < 8192)
            && index.bytes().all(|byte| byte.is_ascii_digit())
    })
}

struct Running {
    session: network::Session,
    generation: u32,
    plan: Plan,
    since: Instant,
    failures: usize,
    retry_at: Option<Instant>,
    health: Health,
}

impl Running {
    fn retry_delay(&self) -> Option<Duration> {
        recovery_delay_for(
            self.plan.recover,
            &self.plan.mode,
            self.failures,
            network::is_elevated() || self.session.using_service(),
        )
    }
}

fn recovery_delay(enabled: bool, mode: &str, failures: usize) -> Option<Duration> {
    recovery_delay_for(enabled, mode, failures, false)
}

fn recovery_delay_for(
    enabled: bool,
    mode: &str,
    failures: usize,
    elevated: bool,
) -> Option<Duration> {
    if enabled && (matches!(mode, "local" | "system") || (mode == "tun" && elevated)) {
        RETRY_DELAYS.get(failures).copied()
    } else {
        None
    }
}

#[derive(Default)]
struct Slot {
    active: Option<Running>,
    message: Option<&'static str>,
    events: VecDeque<Event>,
    next_event: u64,
    verification: Option<(String, u32, u64, bool)>,
}

#[derive(Clone, serde::Serialize)]
pub struct Event {
    sequence: u64,
    timestamp: u64,
    level: &'static str,
    message: String,
    session_id: Option<String>,
    operation_id: u64,
}

impl Slot {
    fn record(&mut self, level: &'static str, message: impl Into<String>) {
        let message = message.into();
        crate::logs::append("supervisor", level, &message);
        const LIMIT: usize = 160;
        if self.events.len() == LIMIT {
            self.events.pop_front();
        }
        self.next_event += 1;
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        self.events.push_back(Event {
            sequence: self.next_event,
            timestamp,
            level,
            message,
            session_id: self.active.as_ref().map(|active| active.session.id.clone()),
            operation_id: self.next_event,
        });
    }
}

#[derive(Default)]
pub struct Supervisor {
    slot: Mutex<Slot>,
    closing: AtomicBool,
    stop_epoch: AtomicU64,
    transition: AtomicU64,
    control: tokio::sync::Mutex<()>,
    dns_capture_active: AtomicBool,
    dns_seq: AtomicU64,
    dns_entries: Mutex<VecDeque<DnsLogEntry>>,
}

#[derive(serde::Serialize)]
pub struct Status {
    connection: ConnectionState,
    phase: &'static str,
    message: Option<&'static str>,
    session_id: Option<String>,
    node_tag: Option<String>,
    node_health: Option<&'static str>,
}

struct NodeCheck {
    session: String,
    generation: u32,
    revision: u64,
    tag: String,
    controller: Controller,
}

struct MihomoCheck {
    session: String,
    generation: u32,
    revision: u64,
    controller: Controller,
}

impl MihomoCheck {
    fn is_current(&self, active: &Running) -> bool {
        active.session.id == self.session
            && active.session.generation() == self.generation
            && active.session.ready()
            && active.plan.monitors_mihomo()
            && active.health.revision == self.revision
    }
}

fn is_usable_mihomo_choice(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() || matches!(trimmed, "DIRECT" | "REJECT" | "REJECT-DROP" | "PASS") {
        return false;
    }
    const INFO_KEYWORDS: &[&str] = &[
        "剩余流量",
        "过期时间",
        "套餐到期",
        "距离下次重置",
        "官网",
        "网址",
    ];
    !INFO_KEYWORDS.iter().any(|kw| trimmed.contains(kw))
}

impl NodeCheck {
    fn is_current(&self, active: &Running) -> bool {
        active.session.id == self.session
            && active.session.generation() == self.generation
            && active.session.ready()
            && active.plan.monitors_node()
            && active.health.revision == self.revision
    }
}

pub struct Link {
    pub id: String,
    pub generation: u32,
    pub port: u16,
    pub controller: Controller,
    pub route_revision: u64,
    pub core: network::Core,
}

impl Supervisor {
    pub fn intent_epoch(&self) -> u64 {
        self.stop_epoch.load(Ordering::Acquire)
    }
    pub fn cancel_pending(&self) {
        self.stop_epoch.fetch_add(1, Ordering::AcqRel);
    }
    pub fn start(&self, plan: Plan) -> Result<(), String> {
        self.start_at(self.intent_epoch(), plan)
    }
    pub fn start_at(&self, epoch: u64, plan: Plan) -> Result<(), String> {
        self.start_using_at(epoch, plan, Plan::start)
    }
    fn start_using(
        &self,
        plan: Plan,
        launch: impl FnOnce(&Plan) -> Result<network::Session, String>,
    ) -> Result<(), String> {
        self.start_using_at(self.intent_epoch(), plan, launch)
    }
    fn start_using_at(
        &self,
        epoch: u64,
        plan: Plan,
        launch: impl FnOnce(&Plan) -> Result<network::Session, String>,
    ) -> Result<(), String> {
        if epoch != self.intent_epoch() {
            return Err("连接已被手动停止取消".into());
        }
        self.transition.store(1, Ordering::Release);
        let result = self.launch_using(epoch, plan, launch);
        self.transition
            .store(if result.is_ok() { 0 } else { 3 }, Ordering::Release);
        result
    }
    pub fn record_verification(&self, link: &Link, ok: bool) -> bool {
        let Ok(mut slot) = self.slot.lock() else {
            return false;
        };
        if !slot.active.as_ref().is_some_and(|a| {
            a.session.id == link.id
                && a.session.generation() == link.generation
                && a.health.revision == link.route_revision
        }) {
            return false;
        }
        slot.verification = Some((link.id.clone(), link.generation, link.route_revision, ok));
        slot.record(
            if ok { "info" } else { "warn" },
            if ok {
                "整体连通性检查通过"
            } else {
                "整体连通性检查失败；入口就绪不代表互联网可用"
            },
        );
        true
    }

    fn launch_using(
        &self,
        epoch: u64,
        plan: Plan,
        launch: impl FnOnce(&Plan) -> Result<network::Session, String>,
    ) -> Result<(), String> {
        let mut slot = self.slot.lock().map_err(|_| "代理状态不可用")?;
        if self.closing.load(Ordering::Acquire) {
            return Err("应用正在退出".into());
        }
        if slot
            .active
            .as_ref()
            .is_some_and(|active| active.session.running())
        {
            return Err("代理已经运行".into());
        }
        if epoch != self.intent_epoch() {
            return Err("连接已被手动停止取消".into());
        }
        let session = match launch(&plan) {
            Ok(session) => session,
            Err(error) => {
                slot.record("error", "网络进程启动失败");
                return Err(error);
            }
        };
        if epoch != self.intent_epoch() {
            session
                .stop()
                .map_err(|e| format!("已取消连接，但恢复网络失败：{e}"))?;
            return Err("连接已被手动停止取消".into());
        }
        slot.verification = None;
        slot.active = Some(Running {
            session,
            generation: 0,
            plan,
            since: Instant::now(),
            failures: 0,
            retry_at: None,
            health: Health::default(),
        });
        slot.message = None;
        slot.record("info", "本地网络入口已就绪");
        Ok(())
    }

    pub fn stop(&self) -> Result<(), String> {
        self.cancel_pending();
        self.transition.store(2, Ordering::Release);
        let mut slot = self.slot.lock().map_err(|_| "代理状态不可用")?;
        slot.message = None;
        let result = match slot.active.take() {
            Some(active) => active.session.stop().or_else(|_| network::recover()),
            None => network::recover(),
        };
        if result.is_ok() {
            slot.record("info", "已停止代理并结束网络接管");
        } else {
            slot.record("error", "代理已请求停止，网络设置恢复暂未确认");
        }
        self.transition
            .store(if result.is_ok() { 0 } else { 3 }, Ordering::Release);
        result
    }

    pub fn shutdown(&self) -> Result<(), String> {
        self.closing.store(true, Ordering::Release);
        self.stop()
    }

    pub fn connection_state(&self) -> ConnectionState {
        self.status().connection
    }

    pub fn status(&self) -> Status {
        let Ok(slot) = self.slot.try_lock() else {
            return Status {
                connection: ConnectionState {
                    state: match self.transition.load(Ordering::Acquire) {
                        1 => ConnectionPhase::Starting,
                        2 => ConnectionPhase::Stopping,
                        3 => ConnectionPhase::Error,
                        _ => ConnectionPhase::Recovering,
                    },
                    session_id: None,
                    operation_id: self.intent_epoch(),
                    failure_stage: None,
                    recoverable: true,
                    attempts: 0,
                    reason: Some("连接已被手动停止取消".into()),
                },
                phase: "busy",
                message: None,
                session_id: None,
                node_tag: None,
                node_health: None,
            };
        };
        let phase = match &slot.active {
            Some(active) if active.session.ready() => "running",
            Some(_) => "recovering",
            None => "stopped",
        };
        let message = if phase == "recovering" {
            if slot
                .active
                .as_ref()
                .is_some_and(|active| active.session.recovering_tun())
            {
                Some("TUN 已中断，正在恢复本次连接")
            } else {
                Some("内核已退出，正在检查能否恢复")
            }
        } else {
            slot.message
        };
        let running = slot.active.as_ref().filter(|_| phase == "running");
        let observed = slot.active.as_ref().and_then(|a| {
            slot.verification
                .as_ref()
                .filter(|(id, generation, revision, _)| {
                    id == &a.session.id
                        && *generation == a.session.generation()
                        && *revision == a.health.revision
                })
                .map(|v| v.3)
        });
        let state = match self.transition.load(Ordering::Acquire) {
            1 => ConnectionPhase::Starting,
            2 => ConnectionPhase::Stopping,
            3 => ConnectionPhase::Error,
            _ => match phase {
                "recovering" => ConnectionPhase::Recovering,
                "running" => match observed {
                    Some(true) => ConnectionPhase::Verified,
                    Some(false) => ConnectionPhase::VerificationFailed,
                    None => ConnectionPhase::EntryReady,
                },
                _ => ConnectionPhase::Disconnected,
            },
        };
        Status {
            connection: ConnectionState {
                state,
                session_id: slot.active.as_ref().map(|a| {
                    format!(
                        "{}:{}:{}",
                        a.session.id,
                        a.session.generation(),
                        a.health.revision
                    )
                }),
                operation_id: self.intent_epoch(),
                failure_stage: if state == ConnectionPhase::VerificationFailed {
                    Some("internet-verification")
                } else if state == ConnectionPhase::Error {
                    Some("connection-control")
                } else {
                    None
                },
                recoverable: state != ConnectionPhase::Disconnected,
                attempts: slot.active.as_ref().map_or(0, |a| a.failures),
                reason: message.map(str::to_owned),
            },
            phase,
            message,
            session_id: running.map(|active| active.session.id.clone()),
            node_tag: running
                .and_then(|active| active.plan.selected_node())
                .map(str::to_owned),
            node_health: running
                .filter(|active| active.plan.monitors_node() || active.plan.monitors_mihomo())
                .map(|active| active.health.state.name()),
        }
    }

    pub fn live(&self) -> Result<Option<Link>, String> {
        let slot = self.slot.lock().map_err(|_| "代理状态不可用")?;
        Ok(slot
            .active
            .as_ref()
            .filter(|active| active.session.ready())
            .map(|active| Link {
                id: active.session.id.clone(),
                generation: active.session.generation(),
                port: active.session.port,
                controller: active.session.controller.clone(),
                route_revision: active.health.revision,
                core: active.plan.settings.core,
            }))
    }

    pub fn active_dns_context(&self) -> Option<(network::Core, String, u16, Controller)> {
        let slot = self.slot.lock().ok()?;
        let active = slot
            .active
            .as_ref()
            .filter(|active| active.session.ready())?;
        Some((
            active.plan.settings.core,
            active.plan.mode.clone(),
            active.session.port,
            active.session.controller.clone(),
        ))
    }

    pub fn session_uptime(&self) -> Option<Duration> {
        let slot = self.slot.try_lock().ok()?;
        slot.active.as_ref().map(|active| active.since.elapsed())
    }

    pub fn active_system_proxy(&self) -> Option<(u16, Option<String>, Duration)> {
        if self.closing.load(Ordering::Acquire) {
            return None;
        }
        let slot = self.slot.try_lock().ok()?;
        let active = slot
            .active
            .as_ref()
            .filter(|active| active.session.ready() && active.plan.mode == "system")?;
        Some((
            active.session.port,
            active.plan.options.bypass.clone(),
            active.since.elapsed(),
        ))
    }

    pub fn record_notice(&self, level: &'static str, message: impl Into<String>) {
        if let Ok(mut slot) = self.slot.lock() {
            slot.record(level, message);
        }
    }

    pub fn on_network_change(&self, reason: &str) -> Option<(network::Core, Controller)> {
        let Ok(mut slot) = self.slot.lock() else {
            return None;
        };
        let label = match reason {
            "system-resumed" => "系统已从睡眠/休眠唤醒，正在加速刷新链路状态",
            "interface-changed" => "检测到系统网络接口变化（如切换 Wi-Fi），正在重新检查连接",
            _ => "检测到网络环境变更",
        };
        slot.record("info", label);
        let active = slot.active.as_mut()?;
        if active.session.ready() {
            if active.plan.monitors_node() || active.plan.monitors_mihomo() {
                active.health.next_check = Instant::now() + Duration::from_secs(2);
            }
            return Some((active.plan.settings.core, active.session.controller.clone()));
        }
        if !active.session.running() {
            active.failures = 0;
            active.retry_at = Some(Instant::now());
            slot.record("info", "检测到网络恢复，立即重新尝试拉起代理内核");
        }
        None
    }

    pub fn set_dns_capture(&self, enabled: bool) {
        self.dns_capture_active.store(enabled, Ordering::Release);
    }

    pub fn dns_queries(&self) -> Vec<DnsLogEntry> {
        self.dns_entries
            .lock()
            .map(|entries| entries.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub fn clear_dns_queries(&self) {
        if let Ok(mut entries) = self.dns_entries.lock() {
            entries.clear();
        }
    }

    pub async fn watch_dns_logs(app: tauri::AppHandle) {
        use tauri::Manager;
        let state = app.state::<Self>();
        while !state.closing.load(Ordering::Acquire) {
            if !state.dns_capture_active.load(Ordering::Acquire) {
                tokio::time::sleep(Duration::from_millis(300)).await;
                continue;
            }
            let current = || {
                state.slot.try_lock().ok().and_then(|slot| {
                    slot.active
                        .as_ref()
                        .filter(|active| active.session.ready())
                        .map(|active| active.session.id.clone())
                })
            };
            let link = state.slot.try_lock().ok().and_then(|slot| {
                slot.active
                    .as_ref()
                    .filter(|active| active.session.ready())
                    .map(|active| (active.session.id.clone(), active.session.controller.clone()))
            });
            if let Some((id, controller)) = link {
                controller
                    .stream_debug_logs(
                        || {
                            !state.closing.load(Ordering::Acquire)
                                && state.dns_capture_active.load(Ordering::Acquire)
                                && current().is_some_and(|cur| cur == id)
                        },
                        |_, payload| {
                            let Some(mut parsed) = telemetry::parse_dns_log_line(&payload) else {
                                return;
                            };
                            parsed.id = state.dns_seq.fetch_add(1, Ordering::Relaxed) + 1;
                            if let Ok(mut entries) = state.dns_entries.lock() {
                                const MAX_DNS_LOG_ENTRIES: usize = 200;
                                if entries.len() >= MAX_DNS_LOG_ENTRIES {
                                    entries.pop_front();
                                }
                                entries.push_back(parsed);
                            }
                        },
                    )
                    .await;
            }
            tokio::time::sleep(Duration::from_millis(400)).await;
        }
    }

    fn update_plan_inner(
        &self,
        id: &str,
        event: &'static str,
        notice: Option<&'static str>,
        failed_tag: Option<&str>,
        keep_cooldowns: bool,
        update: impl FnOnce(&mut Plan),
    ) -> bool {
        if let Ok(mut slot) = self.slot.lock() {
            if let Some(active) = slot
                .active
                .as_mut()
                .filter(|active| active.session.id == id)
            {
                update(&mut active.plan);
                active
                    .session
                    .remember_tun_route(active.plan.routing_mode, &active.plan.settings.config);
                if active.plan.settings.core == network::Core::Mihomo {
                    active.session.sync_mihomo_config(
                        &active.plan.settings.config,
                        &active.plan.settings.selections,
                    );
                }
                if let Some(tag) = failed_tag {
                    active.health.mark_failed(tag);
                }
                if keep_cooldowns {
                    active.health.reset_keeping_cooldowns();
                } else {
                    active.health.reset();
                }
                slot.message = notice;
                slot.record("info", event);
                return true;
            }
        }
        false
    }

    fn update_plan(
        &self,
        id: &str,
        event: &'static str,
        notice: Option<&'static str>,
        update: impl FnOnce(&mut Plan),
    ) -> bool {
        self.update_plan_inner(id, event, notice, None, false, update)
    }

    pub async fn switch_node(&self, tag: String) -> Result<(), String> {
        if !valid_tag(&tag) {
            return Err("节点标识无效".into());
        }
        let intended = self.live()?.ok_or("代理未运行")?.id;
        let epoch = self.intent_epoch();
        let _guard = self.control.lock().await;
        let active = self
            .live()?
            .filter(|a| a.id == intended && epoch == self.intent_epoch())
            .filter(|active| active.core == network::Core::Singbox)
            .ok_or("节点模式未运行")?;
        active.controller.switch(&tag).await?;
        if !self.update_plan(&active.id, "已切换代理节点", None, |plan| {
            plan.settings.config["outbounds"][0]["default"] = tag.into();
        }) {
            return Err("代理会话已变化，请重新切换节点".into());
        }
        Ok(())
    }

    pub async fn mihomo_groups(&self) -> Result<Vec<crate::telemetry::ProxyGroup>, String> {
        let active = self
            .live()?
            .filter(|active| active.core == network::Core::Mihomo)
            .ok_or("Mihomo 原配置模式未运行")?;
        let groups = active.controller.groups().await?;
        if !self.live()?.is_some_and(|current| current.id == active.id) {
            return Err("Mihomo 会话已变化，请刷新策略组".into());
        }
        Ok(groups)
    }

    pub async fn switch_mihomo_group(&self, group: &str, choice: &str) -> Result<(), String> {
        let intended = self.live()?.ok_or("代理未运行")?.id;
        let epoch = self.intent_epoch();
        let _guard = self.control.lock().await;
        let active = self
            .live()?
            .filter(|a| a.id == intended && epoch == self.intent_epoch())
            .filter(|active| active.core == network::Core::Mihomo)
            .ok_or("Mihomo 原配置模式未运行")?;
        let groups = active.controller.groups().await?;
        if !groups.iter().any(|candidate| {
            candidate.manual
                && candidate.name == group
                && candidate.choices.iter().any(|target| target == choice)
        }) {
            return Err("此策略组的可选出站已变化，请重新选择".into());
        }
        active.controller.switch_group(group, choice).await?;
        if !self.update_plan(&active.id, "已切换 Mihomo 策略组", None, |plan| {
            plan.settings.selections.insert(group.into(), choice.into());
        }) {
            return Err("Mihomo 会话已变化，请重新选择".into());
        }
        Ok(())
    }

    pub async fn reload_mihomo(&self, config: Value) -> Result<(), String> {
        let _guard = self.control.lock().await;
        let (
            id,
            controller,
            old,
            port,
            tun_iface,
            tun_ipv6,
            allow_lan,
            tun_stack,
            tun_strict_route,
            mode,
            selections,
        ) = {
            let slot = self.slot.lock().map_err(|_| "代理状态不可用")?;
            let active = slot
                .active
                .as_ref()
                .filter(|active| {
                    active.session.ready() && active.plan.settings.core == network::Core::Mihomo
                })
                .ok_or("Mihomo 原配置模式未运行")?;
            (
                active.session.id.clone(),
                active.session.controller.clone(),
                active.plan.settings.config.clone(),
                active.plan.port,
                active.session.active_tun_interface(),
                active.session.tun_ipv6,
                active.session.allow_lan,
                active.session.tun_stack.clone(),
                active.session.tun_strict_route,
                active.plan.routing_mode,
                active.plan.settings.selections.clone(),
            )
        };
        let prepare = |profile: &Value| match tun_iface.as_deref() {
            Some(interface) => crate::mihomo::prepare_native_tun_with_options(
                profile,
                port,
                mode,
                interface,
                tun_ipv6,
                allow_lan,
                &tun_stack,
                tun_strict_route,
            ),
            None => crate::mihomo::prepare_with_lan(profile, port, mode, allow_lan),
        };
        let next = prepare(&config)?;
        match controller.reload_mihomo(next).await {
            Ok(true) => {}
            Ok(false) => return Err("Mihomo 拒绝了更新，连接继续使用原配置".into()),
            Err(error) => {
                if let Ok(previous) = prepare(&old) {
                    if controller
                        .reload_mihomo(previous)
                        .await
                        .is_ok_and(|restored| restored)
                    {
                        crate::mihomo::restore_selections(
                            &controller,
                            selections,
                            Duration::from_secs(4),
                        )
                        .await;
                        self.update_plan(&id, "Mihomo 更新中断，已恢复原配置", None, |_| {});
                        return Err(format!("{error}，已恢复原配置"));
                    }
                }
                return Err("无法确认配置更新结果，请停止代理后重新连接".into());
            }
        }
        crate::mihomo::restore_selections(&controller, selections, Duration::from_secs(4)).await;
        if !self.update_plan(&id, "已应用 Mihomo 原配置更新", None, |plan| {
            plan.settings.config = config;
        }) {
            return Err("Mihomo 会话已变化，请重新应用更新".into());
        }
        Ok(())
    }

    pub async fn change_mode(&self, mode: network::RoutingMode) -> Result<(), String> {
        let _guard = self.control.lock().await;
        let active = self.live()?.ok_or("代理内核未运行")?;
        active.controller.routing_mode(mode.name()).await?;
        if !self.update_plan(&active.id, "已切换路由模式", None, |plan| {
            plan.routing_mode = mode
        }) {
            return Err("代理会话已变化，请重新切换路由模式".into());
        }
        Ok(())
    }

    pub async fn configure_failover(
        &self,
        enabled: bool,
        groups: Vec<Vec<String>>,
    ) -> Result<(), String> {
        let _guard = self.control.lock().await;
        let mut slot = self.slot.lock().map_err(|_| "代理状态不可用")?;
        if let Some(active) = slot.active.as_mut().filter(|active| {
            active.plan.failover != enabled || active.plan.fallback_groups != groups
        }) {
            active.plan.failover = enabled;
            active.plan.fallback_groups = groups;
            active.health.reset();
        }
        Ok(())
    }

    fn node_check(&self) -> Option<NodeCheck> {
        let slot = self.slot.try_lock().ok()?;
        let active = slot.active.as_ref()?;
        if !active.session.ready()
            || !active.plan.monitors_node()
            || Instant::now() < active.health.next_check
        {
            return None;
        }
        Some(NodeCheck {
            session: active.session.id.clone(),
            generation: active.session.generation(),
            revision: active.health.revision,
            tag: active.plan.selected_node().unwrap_or("proxy").to_owned(),
            controller: active.session.controller.clone(),
        })
    }

    fn record_check(&self, check: &NodeCheck, result: Reachability) -> Vec<String> {
        let Ok(mut slot) = self.slot.lock() else {
            return Vec::new();
        };
        let Some(active) = slot
            .active
            .as_mut()
            .filter(|active| check.is_current(active))
        else {
            return Vec::new();
        };
        let previous = active.health.state;
        active.health.record(result);
        let down = active.health.state == Reachability::Unreachable;
        let candidates = if down {
            active
                .health
                .next_standbys(&active.plan.standbys(&check.tag))
        } else {
            Vec::new()
        };
        if down && previous != Reachability::Unreachable {
            slot.record("warn", "当前节点连续两次探测失败");
        }
        candidates
    }

    async fn check_node(&self, check: NodeCheck) {
        self.check_node_using(check, |controller, tag| async move {
            failover::probe_with_uplink_guard(&controller, &tag, "direct").await
        })
        .await;
    }

    async fn check_node_using<P, F>(&self, check: NodeCheck, probe: P)
    where
        P: Fn(Controller, String) -> F,
        F: std::future::Future<Output = Reachability> + Send + 'static,
    {
        let result = probe(check.controller.clone(), check.tag.clone()).await;
        let candidates = self.record_check(&check, result);
        let mut search = tokio::task::JoinSet::new();
        for (priority, tag) in candidates.into_iter().enumerate() {
            let pending = probe(check.controller.clone(), tag.clone());
            search.spawn(async move { (priority, pending.await, tag) });
        }
        let mut best = None;
        while let Some(outcome) = search.join_next().await {
            if let Ok((priority, Reachability::Healthy, tag)) = outcome {
                if best.as_ref().is_none_or(|(index, _)| priority < *index) {
                    best = Some((priority, tag));
                }
            }
        }
        let Some((_, tag)) = best else { return };
        let _guard = self.control.lock().await;
        let current = self.slot.lock().ok().is_some_and(|slot| {
            slot.active
                .as_ref()
                .is_some_and(|active| check.is_current(active))
        });
        if current && check.controller.switch(&tag).await.is_ok() {
            let _ = check
                .controller
                .close_connections_for_chain(&check.tag)
                .await;
            self.update_plan_inner(
                &check.session,
                "当前节点失联，已切换到同订阅的可用节点",
                Some("原节点失联，已自动换线"),
                Some(&check.tag),
                true,
                |plan| {
                    plan.settings.config["outbounds"][0]["default"] = tag.into();
                },
            );
        }
    }

    fn mihomo_check(&self) -> Option<MihomoCheck> {
        let slot = self.slot.try_lock().ok()?;
        let active = slot.active.as_ref()?;
        if !active.session.ready()
            || !active.plan.monitors_mihomo()
            || Instant::now() < active.health.next_check
        {
            return None;
        }
        Some(MihomoCheck {
            session: active.session.id.clone(),
            generation: active.session.generation(),
            revision: active.health.revision,
            controller: active.session.controller.clone(),
        })
    }

    async fn check_mihomo(&self, check: MihomoCheck) {
        let Ok(groups) = check.controller.groups().await else {
            return;
        };
        let primary = groups
            .iter()
            .find(|g| {
                g.manual
                    && g.name != "GLOBAL"
                    && g.choices.iter().any(|c| is_usable_mihomo_choice(c))
            })
            .or_else(|| {
                groups
                    .iter()
                    .find(|g| g.manual && g.choices.iter().any(|c| is_usable_mihomo_choice(c)))
            });
        let Some(primary) = primary else {
            return;
        };
        let selected = primary.selected.clone();
        if !is_usable_mihomo_choice(&selected) {
            return;
        }
        let result =
            failover::probe_with_uplink_guard(&check.controller, &selected, "DIRECT").await;
        let confirmed_down = {
            let Ok(mut slot) = self.slot.lock() else {
                return;
            };
            let Some(active) = slot
                .active
                .as_mut()
                .filter(|active| check.is_current(active))
            else {
                return;
            };
            let previous = active.health.state;
            active.health.record(result);
            let down = active.health.state == Reachability::Unreachable;
            if down && previous != Reachability::Unreachable {
                slot.record(
                    "warn",
                    format!("Mihomo 当前节点「{selected}」连续两次探测失败"),
                );
            }
            down
        };
        if !confirmed_down {
            return;
        }
        let Ok(delays) = check
            .controller
            .probe_group_delays(&primary.name, "https://www.gstatic.com/generate_204", 4200)
            .await
        else {
            return;
        };
        let cooled_down: std::collections::HashSet<String> = self
            .slot
            .lock()
            .ok()
            .and_then(|slot| {
                slot.active.as_ref().map(|active| {
                    primary
                        .choices
                        .iter()
                        .filter(|c| active.health.is_cooled_down(c))
                        .cloned()
                        .collect()
                })
            })
            .unwrap_or_default();
        let mut usable: Vec<(bool, u64, &String)> = primary
            .choices
            .iter()
            .filter(|choice| *choice != &selected && is_usable_mihomo_choice(choice))
            .filter_map(|choice| {
                delays
                    .get(choice.as_str())
                    .copied()
                    .filter(|ms| *ms > 0)
                    .map(|ms| (cooled_down.contains(choice.as_str()), ms, choice))
            })
            .collect();
        usable.sort_by_key(|(is_cooled, ms, _)| (*is_cooled, *ms));
        let Some((_, _, best)) = usable.first() else {
            return;
        };
        let best = (*best).clone();
        let _guard = self.control.lock().await;
        let current = self.slot.lock().ok().is_some_and(|slot| {
            slot.active
                .as_ref()
                .is_some_and(|active| check.is_current(active))
        });
        if current
            && check
                .controller
                .switch_group(&primary.name, &best)
                .await
                .is_ok()
        {
            let _ = check
                .controller
                .close_connections_for_chain(&selected)
                .await;
            let group_name = primary.name.clone();
            self.update_plan_inner(
                &check.session,
                "Mihomo 主节点失联，已自动切换可用节点",
                Some("Mihomo 主节点失联，已自动切线"),
                Some(&selected),
                true,
                |plan| {
                    plan.settings.selections.insert(group_name, best);
                },
            );
        }
    }

    pub async fn watch_nodes(app: tauri::AppHandle) {
        use tauri::Manager;
        let state = app.state::<Self>();
        while !state.closing.load(Ordering::Acquire) {
            if let Some(check) = state.node_check() {
                state.check_node(check).await;
            }
            if let Some(check) = state.mihomo_check() {
                state.check_mihomo(check).await;
            }
            tokio::time::sleep(Duration::from_millis(700)).await;
        }
    }

    pub fn events(&self) -> Result<Vec<Event>, String> {
        let slot = self
            .slot
            .try_lock()
            .map_err(|_| "代理正在处理网络状态，请稍后刷新")?;
        Ok(slot.events.iter().cloned().collect())
    }

    pub fn load_persisted_events(&self) {
        let Ok(mut slot) = self.slot.lock() else {
            return;
        };
        if !slot.events.is_empty() {
            return;
        }
        for (timestamp, level, message) in crate::logs::read_tail(80) {
            slot.next_event += 1;
            let seq = slot.next_event;
            slot.events.push_back(Event {
                sequence: seq,
                timestamp,
                level,
                message,
                session_id: None,
                operation_id: 0,
            });
        }
    }

    pub fn clear_events(&self) -> Result<(), String> {
        let mut slot = self.slot.lock().map_err(|_| "代理状态不可用")?;
        slot.events.clear();
        crate::logs::clear_disk_logs();
        Ok(())
    }

    pub async fn probe_delay(&self, name: &str, url: &str, timeout_ms: u64) -> Result<u64, String> {
        let active = self.live()?.ok_or("代理内核未运行")?;
        active.controller.probe_delay(name, url, timeout_ms).await
    }

    pub async fn probe_group_delays(
        &self,
        group: &str,
        url: &str,
        timeout_ms: u64,
    ) -> Result<std::collections::BTreeMap<String, u64>, String> {
        let active = self.live()?.ok_or("代理内核未运行")?;
        active
            .controller
            .probe_group_delays(group, url, timeout_ms)
            .await
    }

    pub async fn close_connection(&self, id: &str) -> Result<(), String> {
        let active = self.live()?.ok_or("代理内核未运行")?;
        active.controller.close_connection(id).await
    }

    pub async fn close_all_connections(&self) -> Result<(), String> {
        let active = self.live()?.ok_or("代理内核未运行")?;
        active.controller.close_all_connections().await
    }

    pub async fn watch_core_logs(app: tauri::AppHandle) {
        use tauri::Manager;
        let state = app.state::<Self>();
        while !state.closing.load(Ordering::Acquire) {
            let current = || {
                state.slot.try_lock().ok().and_then(|slot| {
                    slot.active
                        .as_ref()
                        .filter(|active| active.session.ready())
                        .map(|active| active.session.id.clone())
                })
            };
            let link = state.slot.try_lock().ok().and_then(|slot| {
                slot.active
                    .as_ref()
                    .filter(|active| active.session.ready())
                    .map(|active| (active.session.id.clone(), active.session.controller.clone()))
            });
            if let Some((id, controller)) = link {
                controller
                    .stream_logs(
                        || {
                            !state.closing.load(Ordering::Acquire)
                                && current().is_some_and(|current| current == id)
                        },
                        |level, message| {
                            if let Ok(mut slot) = state.slot.try_lock() {
                                let now = SystemTime::now()
                                    .duration_since(UNIX_EPOCH)
                                    .unwrap_or_default()
                                    .as_secs();
                                let duplicate = slot
                                    .events
                                    .iter()
                                    .rev()
                                    .take_while(|entry| now.saturating_sub(entry.timestamp) < 5)
                                    .any(|entry| entry.level == level && entry.message == message);
                                if !duplicate
                                    && slot
                                        .active
                                        .as_ref()
                                        .is_some_and(|active| active.session.id == id)
                                {
                                    slot.record(level, message);
                                }
                            }
                        },
                    )
                    .await;
            }
            tokio::time::sleep(Duration::from_millis(700)).await;
        }
    }

    pub fn configure_recovery(&self, enabled: bool) -> Result<(), String> {
        let mut slot = self.slot.lock().map_err(|_| "代理状态不可用")?;
        if let Some(active) = slot.active.as_mut() {
            active.plan.recover = enabled;
            active.session.configure_tun_recovery(enabled);
        }
        Ok(())
    }

    fn tick(&self) {
        self.tick_using(Plan::start);
    }

    fn tick_using(&self, launch: impl FnOnce(&Plan) -> Result<network::Session, String>) {
        let pending = {
            let Ok(mut slot) = self.slot.try_lock() else {
                return;
            };
            let Some(active) = slot.active.as_mut() else {
                return;
            };
            if active.session.running() {
                if active.session.needs_mihomo_restart() {
                    // Policy changes hold this lock until the in-memory plan is committed.
                    if let Ok(_control) = self.control.try_lock() {
                        if active
                            .session
                            .stage_mihomo_restart(&active.plan.settings, active.plan.routing_mode)
                            .is_err()
                        {
                            active.session.configure_tun_recovery(false);
                            slot.record(
                                "warn",
                                "无法保存本次 Mihomo 恢复所需的配置，正在退出 TUN 接管",
                            );
                        }
                    }
                    return;
                }
                let generation = active.session.generation();
                if generation != active.generation {
                    active.generation = generation;
                    active.health.reset();
                    slot.message = Some("TUN 已自动恢复");
                    slot.record("info", "TUN 连接已恢复，当前节点和路由设置保持生效");
                    return;
                }
                if active.since.elapsed() >= HEALTHY_INTERVAL {
                    active.failures = 0;
                }
                return;
            }
            let Some(delay) = active.retry_delay() else {
                let tun = active.plan.mode == "tun";
                let exhausted = active.failures >= RETRY_DELAYS.len();
                let taken = slot.active.take();
                drop(slot);
                if let Some(active) = taken {
                    let _ = active.session.stop();
                }
                let message = if network::recover().is_err() {
                    "内核已退出，暂未确认 Windows 网络设置已恢复"
                } else if tun {
                    "TUN 内核已退出，重新连接时需要管理员授权"
                } else if exhausted {
                    "自动恢复失败，已退出接管"
                } else {
                    "内核意外退出，已恢复网络设置"
                };
                if let Ok(mut slot) = self.slot.lock() {
                    slot.message = Some(message);
                    slot.record("warn", message);
                }
                return;
            };
            let retry_at = active
                .retry_at
                .get_or_insert_with(|| Instant::now() + delay);
            if Instant::now() < *retry_at || self.closing.load(Ordering::Acquire) {
                return;
            }
            active.failures += 1;
            active.retry_at = None;
            (active.session.id.clone(), active.plan.clone())
        };

        if self.closing.load(Ordering::Acquire) {
            return;
        }
        match launch(&pending.1) {
            Ok(session) => {
                let (stale, previous) = {
                    let Ok(mut slot) = self.slot.lock() else {
                        let _ = session.stop();
                        return;
                    };
                    if self.closing.load(Ordering::Acquire) {
                        (Some(session), None)
                    } else if let Some(active) = slot
                        .active
                        .as_mut()
                        .filter(|active| active.session.id == pending.0)
                    {
                        let previous = std::mem::replace(&mut active.session, session);
                        active.generation = 0;
                        active.since = Instant::now();
                        active.health.reset();
                        slot.message = Some("代理已自动恢复");
                        slot.record("info", "检测到内核中断，代理已自动恢复");
                        (None, Some(previous))
                    } else {
                        (Some(session), None)
                    }
                };
                drop(previous);
                if let Some(session) = stale {
                    let _ = session.stop();
                }
            }
            Err(error) => {
                if let Ok(mut slot) = self.slot.lock() {
                    slot.record("warn", format!("网络恢复尝试失败：{error}"));
                }
            }
        }
    }

    pub fn run(app: tauri::AppHandle) {
        use tauri::Manager;
        let state = app.state::<Self>();
        while !state.closing.load(Ordering::Acquire) {
            state.tick();
            thread::sleep(Duration::from_millis(400));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_recovery_is_bounded_and_never_requests_tun_elevation() {
        assert_eq!(
            recovery_delay(true, "system", 0),
            Some(Duration::from_secs(1))
        );
        assert_eq!(
            recovery_delay(true, "local", 4),
            Some(Duration::from_secs(30))
        );
        assert!(recovery_delay(true, "system", 5).is_none());
        assert!(recovery_delay(false, "local", 0).is_none());
        assert!(recovery_delay(true, "tun", 0).is_none());
    }

    #[test]
    fn event_buffer_retains_latest_entries_in_order() {
        let mut slot = Slot::default();
        for _ in 0..165 {
            slot.record("info", "fixture");
        }
        assert_eq!(slot.events.len(), 160);
        assert_eq!(slot.events.front().unwrap().sequence, 6);
        assert_eq!(slot.events.back().unwrap().sequence, 165);
    }

    #[tokio::test]
    async fn installed_worker_switches_failed_node_and_keeps_the_same_session() {
        use std::{
            io::{BufRead, BufReader, Read, Write},
            net::{TcpListener, TcpStream},
            path::PathBuf,
        };
        let Some(executable) = std::env::var_os("RELAYDESK_INSTALLED_SMOKE_APP").map(PathBuf::from)
        else {
            return;
        };
        let loopback = || TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let unavailable = loopback();
        let first = unavailable.local_addr().unwrap().port();
        let standby = loopback();
        standby.set_nonblocking(true).unwrap();
        let second = standby.local_addr().unwrap().port();
        let port = loopback().local_addr().unwrap().port();
        let supervisor = Supervisor::default();
        let plan = Plan {
            settings: network::CoreSettings::singbox(serde_json::json!({
                "inbounds":[{"type":"mixed","tag":"local","listen":"127.0.0.1","listen_port":port}],
                "outbounds":[
                    {"type":"selector","tag":"proxy","outbounds":["node-0","node-1"],"default":"node-0","interrupt_exist_connections":false},
                    {"type":"http","tag":"node-0","server":"127.0.0.1","server_port":first},
                    {"type":"http","tag":"node-1","server":"127.0.0.1","server_port":second},
                    {"type":"direct","tag":"direct"}
                ],
                "route":{"rules":[],"final":"proxy"}
            })),
            port,
            mode: "local".into(),
            routing_mode: network::RoutingMode::Global,
            recover: true,
            failover: true,
            fallback_groups: vec![vec!["node-0".into(), "node-1".into()]],
            options: Default::default(),
        };
        supervisor
            .start_using(plan, |plan| {
                network::Session::start_using(
                    plan.settings.clone(),
                    plan.port,
                    &plan.mode,
                    plan.routing_mode,
                    &executable,
                    plan.recover,
                )
            })
            .unwrap();
        let original = supervisor.status().session_id.unwrap();
        let next_check = || {
            supervisor
                .slot
                .lock()
                .unwrap()
                .active
                .as_mut()
                .unwrap()
                .health
                .next_check = Instant::now();
            supervisor.node_check().unwrap()
        };
        let probe = |_, tag: String| async move {
            if tag == "node-1" {
                Reachability::Healthy
            } else {
                Reachability::Unreachable
            }
        };
        supervisor.check_node_using(next_check(), probe).await;
        assert_eq!(supervisor.status().node_tag.as_deref(), Some("node-0"));
        supervisor.check_node_using(next_check(), probe).await;
        let status = supervisor.status();
        assert_eq!(status.node_tag.as_deref(), Some("node-1"));
        assert_eq!(status.session_id.as_deref(), Some(original.as_str()));
        assert_eq!(status.message, Some("原节点失联，已自动换线"));

        let upstream = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(6);
            let mut socket = loop {
                match standby.accept() {
                    Ok((socket, _)) => break socket,
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            && Instant::now() < deadline =>
                    {
                        thread::sleep(Duration::from_millis(25));
                    }
                    Err(error) => panic!("standby proxy was never reached: {error}"),
                }
            };
            socket.set_nonblocking(false).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(4)))
                .unwrap();
            fn headers(socket: &mut TcpStream) -> String {
                let mut reader = BufReader::new(socket);
                let mut first = String::new();
                reader.read_line(&mut first).unwrap();
                for line in reader.lines() {
                    if line.unwrap().is_empty() {
                        break;
                    }
                }
                first
            }
            assert!(headers(&mut socket).starts_with("CONNECT fixture.test:80 "));
            socket
                .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .unwrap();
            assert!(headers(&mut socket).starts_with("GET /hello "));
            socket
                .write_all(
                    b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 7\r\n\r\nstandby",
                )
                .unwrap();
        });
        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        client.write_all(b"GET http://fixture.test/hello HTTP/1.1\r\nHost: fixture.test\r\nConnection: close\r\n\r\n").unwrap();
        let mut body = String::new();
        client.read_to_string(&mut body).unwrap();
        upstream.join().unwrap();
        assert!(body.ends_with("standby"));

        let stale = next_check();
        supervisor.switch_node("node-0".into()).await.unwrap();
        supervisor
            .check_node_using(stale, |_, _| async { Reachability::Unreachable })
            .await;
        assert_eq!(supervisor.status().node_tag.as_deref(), Some("node-0"));
        supervisor
            .change_mode(network::RoutingMode::Direct)
            .await
            .unwrap();
        assert!(supervisor.status().node_health.is_none());
        assert!(supervisor.node_check().is_none());
        supervisor.stop().unwrap();
        assert_eq!(supervisor.status().phase, "stopped");
    }

    #[test]
    fn installed_worker_recovers_and_explicit_stop_cancels_it() {
        use std::{
            io::{Read, Write},
            net::{TcpListener, TcpStream},
            path::PathBuf,
        };
        let Some(executable) = std::env::var_os("RELAYDESK_INSTALLED_SMOKE_APP").map(PathBuf::from)
        else {
            return;
        };
        let port = TcpListener::bind(("127.0.0.1", 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let supervisor = Supervisor::default();
        let launch = |plan: &Plan| {
            network::Session::start_using(
                plan.settings.clone(),
                plan.port,
                &plan.mode,
                plan.routing_mode,
                &executable,
                plan.recover,
            )
        };
        let plan = Plan {
            settings: network::CoreSettings::singbox(serde_json::json!({
                "inbounds":[{"type":"mixed","tag":"local","listen":"127.0.0.1","listen_port":port}],
                "outbounds":[
                    {"type":"vless","tag":"proxy","server":"127.0.0.1","server_port":9,"uuid":"00000000-0000-4000-8000-000000000000"},
                    {"type":"direct","tag":"direct"}
                ],
                "route":{"rules":[],"final":"direct","auto_detect_interface":true}
            })),
            port,
            mode: "local".into(),
            routing_mode: network::RoutingMode::Rule,
            recover: true,
            failover: false,
            fallback_groups: Vec::new(),
            options: Default::default(),
        };
        let check_listener = || {
            let endpoint = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            endpoint.set_nonblocking(true).unwrap();
            let endpoint_port = endpoint.local_addr().unwrap().port();
            let echo = thread::spawn(move || {
                let until = Instant::now() + Duration::from_secs(5);
                while Instant::now() < until {
                    if let Ok((mut client, _)) = endpoint.accept() {
                        client
                            .set_read_timeout(Some(Duration::from_secs(1)))
                            .unwrap();
                        let mut buffer = [0; 4096];
                        let _ = client.read(&mut buffer);
                        let _ = client.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 4\r\n\r\nokay");
                        return;
                    }
                    thread::sleep(Duration::from_millis(30));
                }
            });
            let mut proxy = TcpStream::connect(("127.0.0.1", port)).unwrap();
            proxy
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            write!(proxy,"GET http://127.0.0.1:{endpoint_port}/ HTTP/1.1\r\nHost: 127.0.0.1:{endpoint_port}\r\nConnection: close\r\n\r\n").unwrap();
            let mut response = String::new();
            proxy.read_to_string(&mut response).unwrap();
            echo.join().unwrap();
            assert!(response.ends_with("okay"), "{response}");
        };
        supervisor.start_using(plan, launch).unwrap();
        check_listener();
        let before = supervisor.live().unwrap().unwrap().id;
        supervisor
            .slot
            .lock()
            .unwrap()
            .active
            .as_ref()
            .unwrap()
            .session
            .kill_fixture_worker();
        assert_eq!(supervisor.status().phase, "recovering");
        supervisor.tick_using(launch);
        thread::sleep(Duration::from_millis(1200));
        supervisor.tick_using(launch);
        assert_ne!(supervisor.live().unwrap().unwrap().id, before);
        check_listener();
        supervisor.stop().unwrap();
        supervisor.tick_using(|_| panic!("an explicit stop started a new worker"));
        assert_eq!(supervisor.status().phase, "stopped");
        assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
    }
}
