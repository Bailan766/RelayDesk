//! Network safety: TUN one-click self-check and the optional kill switch.
//!
//! Kill switch design (see docs/NETWORK_SAFETY.md):
//! Windows Firewall explicit block rules take precedence over allow rules, so
//! "block everything, allow the core program" cannot work. Instead we add
//! outbound block rules whose remote-address ranges are the complement of
//! (loopback + private/link-local + the node server IPs). The core can still
//! reconnect to its node servers and LAN/DHCP/router-DNS keep working, while
//! ordinary applications cannot leak direct traffic while the core is down.
//! Rules are only engaged after an unexpected core exit (never pre-armed, so
//! rule-mode DIRECT traffic is unaffected while connected), and are removed
//! on intentional stop, app exit, service disconnect, recovery, session
//! abandonment, and at startup (stale-rule cleanup).

use serde_json::Value;
use std::{
    collections::BTreeSet,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    sync::Mutex,
    time::Duration,
};

pub const KILL_SWITCH_RULE_V4: &str = "RelayDesk-KillSwitch-Block-v4";
pub const KILL_SWITCH_RULE_V6: &str = "RelayDesk-KillSwitch-Block-v6";
const MAX_EXCLUDED_IPS: usize = 64;

// ---------------------------------------------------------------------------
// Kill switch state machine (pure, platform independent)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct KillSwitchState {
    /// User opted in (default off).
    pub enabled: bool,
    /// A session is supposed to be active (started, not intentionally stopped).
    pub session_expected: bool,
    /// Firewall block rules are currently installed.
    pub engaged: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KillSwitchEvent {
    SessionStarted,
    /// Core died unexpectedly while the session should stay up.
    CoreDiedUnexpectedly,
    /// Core is healthy again (initial start or recovery succeeded).
    CoreHealthy,
    /// User pressed stop / disconnect.
    IntentionalStop,
    /// Supervisor gave up recovering and tore the session down.
    SessionAbandoned,
    AppExit,
    SetEnabled(bool),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KillSwitchAction {
    None,
    Engage,
    Release,
}

/// Pure transition function. The guard executes the returned action and only
/// flips `engaged` after the executor confirms, so a failed engage (for
/// example without administrator rights) never reports a false "protected".
pub fn decide(
    state: KillSwitchState,
    event: KillSwitchEvent,
) -> (KillSwitchState, KillSwitchAction) {
    let mut next = state;
    let action = match event {
        KillSwitchEvent::SessionStarted => {
            next.session_expected = true;
            KillSwitchAction::None
        }
        KillSwitchEvent::CoreDiedUnexpectedly => {
            if next.enabled && next.session_expected && !next.engaged {
                KillSwitchAction::Engage
            } else {
                KillSwitchAction::None
            }
        }
        KillSwitchEvent::CoreHealthy => {
            if next.engaged {
                KillSwitchAction::Release
            } else {
                KillSwitchAction::None
            }
        }
        KillSwitchEvent::IntentionalStop
        | KillSwitchEvent::SessionAbandoned
        | KillSwitchEvent::AppExit => {
            next.session_expected = false;
            if next.engaged {
                KillSwitchAction::Release
            } else {
                KillSwitchAction::None
            }
        }
        KillSwitchEvent::SetEnabled(enabled) => {
            next.enabled = enabled;
            if !enabled && next.engaged {
                KillSwitchAction::Release
            } else {
                KillSwitchAction::None
            }
        }
    };
    (next, action)
}

// ---------------------------------------------------------------------------
// Address-range complement (pure)
// ---------------------------------------------------------------------------

fn v4_excluded_ranges(excluded: &[Ipv4Addr]) -> Vec<(u32, u32)> {
    // Loopback, private, link-local, CGNAT, documentation/benchmark and
    // multicast/reserved space stay reachable: LAN, DHCP and router DNS must
    // keep working while the kill switch is engaged.
    let mut ranges: Vec<(u32, u32)> = vec![
        (0x0000_0000, 0x00ff_ffff), // 0.0.0.0/8 "this host"
        (0x0a00_0000, 0x0aff_ffff), // 10.0.0.0/8
        (0x6440_0000, 0x647f_ffff), // 100.64.0.0/10 CGNAT
        (0x7f00_0000, 0x7fff_ffff), // 127.0.0.0/8 loopback
        (0xa9fe_0000, 0xa9fe_ffff), // 169.254.0.0/16 link-local
        (0xac10_0000, 0xac1f_ffff), // 172.16.0.0/12
        (0xc000_0000, 0xc000_00ff), // 192.0.0.0/24
        (0xc000_0200, 0xc000_02ff), // 192.0.2.0/24 TEST-NET-1
        (0xc0a8_0000, 0xc0a8_ffff), // 192.168.0.0/16
        (0xc612_0000, 0xc613_ffff), // 198.18.0.0/15 benchmark / fake-ip
        (0xc633_6400, 0xc633_64ff), // 198.51.100.0/24 TEST-NET-2
        (0xcb00_7100, 0xcb00_71ff), // 203.0.113.0/24 TEST-NET-3
        (0xe000_0000, 0xffff_ffff), // multicast + reserved
    ];
    for ip in excluded {
        let value = u32::from(*ip);
        ranges.push((value, value));
    }
    merge_ranges_u32(ranges)
}

fn merge_ranges_u32(mut ranges: Vec<(u32, u32)>) -> Vec<(u32, u32)> {
    ranges.sort_unstable();
    let mut merged: Vec<(u32, u32)> = Vec::new();
    for (start, end) in ranges {
        match merged.last_mut() {
            Some((_, last_end)) if start <= last_end.saturating_add(1) => {
                *last_end = (*last_end).max(end);
            }
            _ => merged.push((start, end)),
        }
    }
    merged
}

fn complement_u32(excluded: &[(u32, u32)]) -> Vec<(u32, u32)> {
    let mut out = Vec::new();
    let mut cursor = 0u32;
    for &(start, end) in excluded {
        if start > cursor {
            out.push((cursor, start - 1));
        }
        cursor = cursor.max(end.saturating_add(1));
        if end == u32::MAX {
            return out;
        }
    }
    if cursor <= u32::MAX {
        out.push((cursor, u32::MAX));
    }
    out
}

/// Remote-address ranges for the IPv4 block rule: all public IPv4 space
/// except the given node server addresses.
pub fn block_ranges_v4(excluded: &[Ipv4Addr]) -> Vec<(Ipv4Addr, Ipv4Addr)> {
    complement_u32(&v4_excluded_ranges(excluded))
        .into_iter()
        .map(|(a, b)| (Ipv4Addr::from(a), Ipv4Addr::from(b)))
        .collect()
}

fn v6_excluded_ranges(excluded: &[Ipv6Addr]) -> Vec<(u128, u128)> {
    let mut ranges: Vec<(u128, u128)> = vec![
        (0, 1), // ::/128 unspecified + ::1 loopback
        // 64:ff9b::/96 NAT64 well-known prefix (embeds IPv4; keep reachable)
        (
            0x0064_ff9b_0000_0000_0000_0000_0000_0000,
            0x0064_ff9b_ffff_ffff_ffff_ffff_ffff_ffff,
        ),
        // 100::/64 discard-only
        (
            0x0100_0000_0000_0000_0000_0000_0000_0000,
            0x0100_0000_ffff_ffff_ffff_ffff_ffff_ffff,
        ),
        // 2001:db8::/32 documentation
        (
            0x2001_0db8_0000_0000_0000_0000_0000_0000,
            0x2001_0db8_ffff_ffff_ffff_ffff_ffff_ffff,
        ),
        // fc00::/7 unique local
        (
            0xfc00_0000_0000_0000_0000_0000_0000_0000,
            0xfdff_ffff_ffff_ffff_ffff_ffff_ffff_ffff,
        ),
        // fe80::/10 link-local
        (
            0xfe80_0000_0000_0000_0000_0000_0000_0000,
            0xfebf_ffff_ffff_ffff_ffff_ffff_ffff_ffff,
        ),
        // ff00::/8 multicast
        (0xff00_0000_0000_0000_0000_0000_0000_0000, u128::MAX),
    ];
    for ip in excluded {
        let value = u128::from(*ip);
        ranges.push((value, value));
    }
    ranges.sort_unstable();
    let mut merged: Vec<(u128, u128)> = Vec::new();
    for (start, end) in ranges {
        match merged.last_mut() {
            Some((_, last_end)) if start <= last_end.saturating_add(1) => {
                *last_end = (*last_end).max(end);
            }
            _ => merged.push((start, end)),
        }
    }
    merged
}

/// Remote-address ranges for the IPv6 block rule.
pub fn block_ranges_v6(excluded: &[Ipv6Addr]) -> Vec<(Ipv6Addr, Ipv6Addr)> {
    let excluded = v6_excluded_ranges(excluded);
    let mut out = Vec::new();
    let mut cursor = 0u128;
    for (start, end) in excluded {
        if start > cursor {
            out.push((Ipv6Addr::from(cursor), Ipv6Addr::from(start - 1)));
        }
        if end == u128::MAX {
            return out;
        }
        cursor = cursor.max(end + 1);
    }
    out.push((Ipv6Addr::from(cursor), Ipv6Addr::from(u128::MAX)));
    out
}

fn format_ranges<T: std::fmt::Display>(ranges: &[(T, T)]) -> String {
    ranges
        .iter()
        .map(|(a, b)| format!("{a}-{b}"))
        .collect::<Vec<_>>()
        .join(",")
}

// ---------------------------------------------------------------------------
// Node server extraction (pure; server addresses only, never credentials)
// ---------------------------------------------------------------------------

/// Collect node server endpoints (host, port) from a sing-box or Mihomo
/// config value. Only `server`/`address` + port fields are read.
pub fn node_server_endpoints(config: &Value) -> Vec<(String, u16)> {
    let mut seen = BTreeSet::new();
    let mut out: Vec<(String, u16)> = Vec::new();
    let mut push = |host: &str, port: u64, out: &mut Vec<(String, u16)>| {
        let host = host.trim().trim_matches(['[', ']']).to_ascii_lowercase();
        if host.is_empty() || host.len() > 253 || !(1..=65535).contains(&port) {
            return;
        }
        if seen.insert((host.clone(), port as u16)) && out.len() < MAX_EXCLUDED_IPS {
            out.push((host, port as u16));
        }
    };
    // sing-box outbounds + WireGuard endpoint peers
    if let Some(outbounds) = config.get("outbounds").and_then(Value::as_array) {
        for outbound in outbounds {
            if let (Some(server), Some(port)) = (
                outbound.get("server").and_then(Value::as_str),
                outbound.get("server_port").and_then(Value::as_u64),
            ) {
                push(server, port, &mut out);
            }
        }
    }
    if let Some(endpoints) = config.get("endpoints").and_then(Value::as_array) {
        for endpoint in endpoints {
            if let Some(peers) = endpoint.get("peers").and_then(Value::as_array) {
                for peer in peers {
                    if let (Some(address), Some(port)) = (
                        peer.get("address").and_then(Value::as_str),
                        peer.get("port").and_then(Value::as_u64),
                    ) {
                        push(address, port, &mut out);
                    }
                }
            }
        }
    }
    // Mihomo proxies
    if let Some(proxies) = config.get("proxies").and_then(Value::as_array) {
        for proxy in proxies {
            if let (Some(server), Some(port)) = (
                proxy.get("server").and_then(Value::as_str),
                proxy.get("port").and_then(Value::as_u64),
            ) {
                push(server, port, &mut out);
            }
        }
    }
    out
}

/// Resolve endpoints to IPs (IP literals pass through). Blocking; call from a
/// blocking context while the network is still healthy when possible.
pub fn resolve_server_ips(endpoints: &[(String, u16)]) -> Vec<IpAddr> {
    use std::net::ToSocketAddrs;
    let mut ips = BTreeSet::new();
    for (host, port) in endpoints.iter().take(MAX_EXCLUDED_IPS) {
        if let Ok(ip) = host.parse::<IpAddr>() {
            ips.insert(ip);
            continue;
        }
        if let Ok(addrs) = (host.as_str(), *port).to_socket_addrs() {
            for addr in addrs.take(4) {
                ips.insert(addr.ip());
            }
        }
    }
    ips.into_iter().take(MAX_EXCLUDED_IPS).collect()
}

// ---------------------------------------------------------------------------
// Firewall executor
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn netsh(args: &[String]) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let status = std::process::Command::new("netsh.exe")
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map_err(|_| "无法运行 Windows 防火墙命令".to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err("Windows 防火墙命令失败（通常需要管理员权限或 TUN 服务）".into())
    }
}

#[cfg(not(windows))]
fn netsh(_args: &[String]) -> Result<(), String> {
    Err("断网保护仅支持 Windows".into())
}

fn add_rule_args(name: &str, remote_ip: &str) -> Vec<String> {
    vec![
        "advfirewall".into(),
        "firewall".into(),
        "add".into(),
        "rule".into(),
        format!("name={name}"),
        "dir=out".into(),
        "action=block".into(),
        "enable=yes".into(),
        "profile=any".into(),
        format!("remoteip={remote_ip}"),
    ]
}

fn delete_rule_args(name: &str) -> Vec<String> {
    vec![
        "advfirewall".into(),
        "firewall".into(),
        "delete".into(),
        "rule".into(),
        format!("name={name}"),
    ]
}

/// Install both block rules. Idempotent: existing RelayDesk rules are removed
/// first so re-engaging never stacks duplicates. On partial failure the
/// already-added rule is rolled back.
pub fn engage_firewall(excluded: &[IpAddr]) -> Result<(), String> {
    let v4: Vec<Ipv4Addr> = excluded
        .iter()
        .filter_map(|ip| match ip {
            IpAddr::V4(ip) => Some(*ip),
            IpAddr::V6(_) => None,
        })
        .collect();
    let v6: Vec<Ipv6Addr> = excluded
        .iter()
        .filter_map(|ip| match ip {
            IpAddr::V6(ip) => Some(*ip),
            IpAddr::V4(_) => None,
        })
        .collect();
    let _ = release_firewall();
    netsh(&add_rule_args(
        KILL_SWITCH_RULE_V4,
        &format_ranges(&block_ranges_v4(&v4)),
    ))?;
    if let Err(error) = netsh(&add_rule_args(
        KILL_SWITCH_RULE_V6,
        &format_ranges(&block_ranges_v6(&v6)),
    )) {
        let _ = netsh(&delete_rule_args(KILL_SWITCH_RULE_V4));
        return Err(error);
    }
    Ok(())
}

/// Remove both block rules. Missing rules are not an error for callers that
/// only want a clean state; the first real failure is still reported.
pub fn release_firewall() -> Result<(), String> {
    let v4 = netsh(&delete_rule_args(KILL_SWITCH_RULE_V4));
    let v6 = netsh(&delete_rule_args(KILL_SWITCH_RULE_V6));
    v4.and(v6)
}

/// Startup / manual recovery: best-effort removal of stale rules left by a
/// crashed process. Safe to call when no rules exist (errors are ignored by
/// the caller); requires the same privilege that created them.
pub fn cleanup_stale_rules() -> Result<(), String> {
    release_firewall()
}

// ---------------------------------------------------------------------------
// Guard: owns the state machine and executes actions via a backend.
// The backend is either the local process (elevated GUI) or the TUN service
// (SYSTEM), decided by the supervisor per session.
// ---------------------------------------------------------------------------

pub trait KillSwitchBackend: Send + Sync {
    fn engage(&self, excluded: &[IpAddr]) -> Result<(), String>;
    fn release(&self) -> Result<(), String>;
}

pub struct LocalBackend;
impl KillSwitchBackend for LocalBackend {
    fn engage(&self, excluded: &[IpAddr]) -> Result<(), String> {
        engage_firewall(excluded)
    }
    fn release(&self) -> Result<(), String> {
        release_firewall()
    }
}

#[derive(Default)]
struct GuardInner {
    state: KillSwitchState,
    /// Node server IPs captured while the session was healthy.
    excluded: Vec<IpAddr>,
    backend: Option<std::sync::Arc<dyn KillSwitchBackend>>,
    last_error: Option<String>,
    last_attempt: Option<std::time::Instant>,
}

#[derive(Default)]
pub struct KillSwitchGuard {
    inner: Mutex<GuardInner>,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KillSwitchStatus {
    pub enabled: bool,
    pub engaged: bool,
    pub session_expected: bool,
    pub last_error: Option<String>,
}

impl KillSwitchGuard {
    pub fn status(&self) -> KillSwitchStatus {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        KillSwitchStatus {
            enabled: inner.state.enabled,
            engaged: inner.state.engaged,
            session_expected: inner.state.session_expected,
            last_error: inner.last_error.clone(),
        }
    }

    pub fn set_backend(&self, backend: Option<std::sync::Arc<dyn KillSwitchBackend>>) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.backend = backend;
    }

    /// Record the node server IPs for the current session (resolved while
    /// healthy) and mark the session as expected to stay up.
    pub fn session_started(&self, enabled: bool, excluded: Vec<IpAddr>) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.excluded = excluded.into_iter().take(MAX_EXCLUDED_IPS).collect();
        let (next, _) = decide(inner.state, KillSwitchEvent::SetEnabled(enabled));
        let (next, _) = decide(next, KillSwitchEvent::SessionStarted);
        inner.state = next;
    }

    /// Feed an event when the TUN service (SYSTEM) owns the firewall rules:
    /// it engages on core death and releases on the next session, stop, or
    /// after a bounded grace period, so the GUI only mirrors the state.
    pub fn on_event_external(&self, event: KillSwitchEvent) -> Option<String> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let (next, action) = decide(inner.state, event);
        inner.state = next;
        match action {
            KillSwitchAction::Engage => {
                inner.state.engaged = true;
                Some("断网保护已由 TUN 服务生效：内核恢复期间已阻断直连流量（节点服务器与局域网除外）".into())
            }
            KillSwitchAction::Release => {
                inner.state.engaged = false;
                Some("断网保护已解除，直连流量恢复".into())
            }
            KillSwitchAction::None => None,
        }
    }

    /// Feed an event; executes engage/release outside the lock and only
    /// records `engaged` after executor confirmation. Returns a human
    /// readable notice when something noteworthy happened.
    pub fn on_event(&self, event: KillSwitchEvent) -> Option<String> {
        let urgent = matches!(
            event,
            KillSwitchEvent::IntentionalStop
                | KillSwitchEvent::AppExit
                | KillSwitchEvent::SetEnabled(false)
        );
        let (action, excluded, backend) = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let (next, action) = decide(inner.state, event);
            inner.state = next;
            // Throttle executor retries (supervisor ticks every 400ms; a
            // failing netsh must not be spawned in a hot loop).
            if action != KillSwitchAction::None && !urgent {
                if inner
                    .last_attempt
                    .is_some_and(|at| at.elapsed() < Duration::from_secs(5))
                {
                    return None;
                }
                inner.last_attempt = Some(std::time::Instant::now());
            }
            (action, inner.excluded.clone(), inner.backend.clone())
        };
        match action {
            KillSwitchAction::None => None,
            KillSwitchAction::Engage => {
                let result = match &backend {
                    Some(backend) => backend.engage(&excluded),
                    None => engage_firewall(&excluded),
                };
                let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                match result {
                    Ok(()) => {
                        inner.state.engaged = true;
                        inner.last_error = None;
                        Some(
                            "断网保护已生效：内核恢复期间已阻断直连流量（节点服务器与局域网除外）"
                                .into(),
                        )
                    }
                    Err(error) => {
                        inner.state.engaged = false;
                        inner.last_error = Some(error.clone());
                        Some(format!("断网保护未能生效：{error}"))
                    }
                }
            }
            KillSwitchAction::Release => {
                let result = match &backend {
                    Some(backend) => backend.release(),
                    None => release_firewall(),
                };
                let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                match result {
                    Ok(()) => {
                        inner.state.engaged = false;
                        inner.last_error = None;
                        Some("断网保护已解除，直连流量恢复".into())
                    }
                    Err(error) => {
                        // Keep engaged=true so a later stop/exit retries.
                        inner.last_error = Some(error.clone());
                        Some(format!(
                            "断网保护解除失败：{error}。可重启 RelayDesk 自动清理，或以管理员身份运行 relaydesk.exe --release-kill-switch"
                        ))
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// TUN self-check: observations -> plain-language evaluation (pure)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default)]
pub struct SelfCheckContext {
    /// "tun" | "system" | "local"
    pub mode: String,
    pub core: String,
    /// "rule" | "global" | "direct"
    pub routing_mode: String,
    pub tun_interface: Option<String>,
    pub node_servers: Vec<(String, u16)>,
}

#[derive(Clone, Debug, Default)]
pub struct Observations {
    pub dns_system_ok: Option<bool>,
    pub dns_system_fake_ip: bool,
    pub dns_system_ms: Option<u64>,
    pub dns_udp_ok: Option<bool>,
    pub tcp_proxy_ok: Option<bool>,
    pub tcp_proxy_ms: Option<u64>,
    pub tcp_direct_ok: Option<bool>,
    pub exit_ip_proxy: Option<String>,
    pub exit_ip_direct: Option<String>,
    /// Node server IPs whose route currently leaves via the TUN interface.
    pub loop_captured_servers: Vec<String>,
    pub loop_checked_servers: usize,
    pub tun_mtu: Option<u32>,
    pub large_transfer_ok: Option<bool>,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfCheckItem {
    pub id: &'static str,
    /// pass | warn | fail | skip
    pub status: &'static str,
    pub title: String,
    pub detail: String,
    pub suggestion: Option<String>,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfCheckReport {
    /// pass | warn | fail
    pub overall: &'static str,
    pub summary: String,
    pub mode: String,
    pub core: String,
    pub checks: Vec<SelfCheckItem>,
}

fn item(
    id: &'static str,
    status: &'static str,
    title: &str,
    detail: String,
    suggestion: Option<&str>,
) -> SelfCheckItem {
    SelfCheckItem {
        id,
        status,
        title: title.into(),
        detail,
        suggestion: suggestion.map(str::to_owned),
    }
}

pub fn is_fake_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let o = ip.octets();
            o[0] == 198 && (o[1] & 0xfe) == 18 // 198.18.0.0/15
        }
        IpAddr::V6(ip) => (ip.segments()[0] & 0xffc0) == 0xfc00, // fc00::/18-ish fake-ip v6
    }
}

/// Local addresses that mean "this route leaves through the RelayDesk TUN".
pub fn is_tun_local_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let o = ip.octets();
            // sing-box TUN 172.28.254.1/30, Mihomo TUN 198.18.0.1/30
            (o[0] == 172 && o[1] == 28 && o[2] == 254)
                || (o[0] == 198 && o[1] == 18 && o[2] == 0 && o[3] <= 3)
        }
        IpAddr::V6(ip) => ip
            .to_string()
            .to_ascii_lowercase()
            .starts_with("fdfe:dcba:9876:"),
    }
}

pub fn evaluate(ctx: &SelfCheckContext, obs: &Observations) -> SelfCheckReport {
    let tun = ctx.mode == "tun";
    let mut checks = Vec::new();

    if !tun {
        checks.push(item(
            "mode",
            "warn",
            "当前不是 TUN 模式",
            format!(
                "当前接管方式为 {}，以下结果反映系统代理/本地端口路径，不能证明 TUN 接管正常。",
                ctx.mode
            ),
            Some("切换到 TUN 虚拟网卡并连接后，再运行一次自检。"),
        ));
    }

    // DNS (system resolver, which TUN should hijack)
    match obs.dns_system_ok {
        Some(true) => checks.push(item(
            "dns",
            "pass",
            "DNS 解析",
            format!(
                "系统解析成功{}（{} ms）。",
                if obs.dns_system_fake_ip { "，返回 Fake-IP，说明 DNS 已被内核接管" } else { "" },
                obs.dns_system_ms.unwrap_or(0)
            ),
            None,
        )),
        Some(false) => checks.push(item(
            "dns",
            "fail",
            "DNS 解析",
            "系统 DNS 解析失败或超时，网页会打不开或打开极慢。".into(),
            Some("确认 TUN 已连接；若仍失败，尝试关闭严格路由后重连，或检查是否有其他 VPN/杀毒软件抢占 DNS。"),
        )),
        None => checks.push(item("dns", "skip", "DNS 解析", "未执行。".into(), None)),
    }

    // UDP (raw DNS query to a public resolver; TUN must forward UDP)
    match obs.dns_udp_ok {
        Some(true) => checks.push(item(
            "udp",
            "pass",
            "UDP 转发",
            "UDP DNS 查询收到应答，UDP 流量可正常转发（游戏、QUIC、Hysteria2 等依赖它）。".into(),
            None,
        )),
        Some(false) => checks.push(item(
            "udp",
            "fail",
            "UDP 转发",
            "UDP 查询无应答。TCP 可能正常，但游戏、语音、QUIC/Hysteria2 节点会连不上。".into(),
            Some("换一个支持 UDP 的节点；若节点本身是 Hysteria2/TUIC，先确认节点服务器 IP 未被 TUN 回环捕获（见下方回环检查）。"),
        )),
        None => checks.push(item("udp", "skip", "UDP 转发", "未执行。".into(), None)),
    }

    // TCP through the proxy entry
    match obs.tcp_proxy_ok {
        Some(true) => checks.push(item(
            "tcp-proxy",
            "pass",
            "代理 TCP 连通",
            format!("经当前节点访问检查地址成功（{} ms）。", obs.tcp_proxy_ms.unwrap_or(0)),
            None,
        )),
        Some(false) => checks.push(item(
            "tcp-proxy",
            "fail",
            "代理 TCP 连通",
            "经当前节点访问检查地址失败，节点本身可能已失联或被封锁。".into(),
            Some("在节点页测速并切换到可用节点；若所有节点都失败，检查订阅是否过期、本机网络是否正常。"),
        )),
        None => checks.push(item("tcp-proxy", "skip", "代理 TCP 连通", "未执行。".into(), None)),
    }

    // Direct TCP (in TUN mode this traffic should be captured by the TUN)
    match obs.tcp_direct_ok {
        Some(true) => checks.push(item(
            "tcp-direct",
            "pass",
            "本机直连 TCP",
            if tun {
                "不走系统代理的 TCP 连接成功，说明 TUN 已接管普通应用流量。".into()
            } else {
                "本机直连 TCP 成功。".into()
            },
            None,
        )),
        Some(false) => checks.push(item(
            "tcp-direct",
            "fail",
            "本机直连 TCP",
            if tun {
                "不走系统代理的连接失败，但代理入口可能正常——这是 TUN 接管异常的典型表现。".into()
            } else {
                "本机直连 TCP 失败，本机网络本身可能有问题。".into()
            },
            Some(if tun {
                "断开后重新连接 TUN；若反复出现，关闭严格路由再试，并运行本自检的回环/MTU 项定位。"
            } else {
                "先确认本机 Wi-Fi/网线与路由器正常。"
            }),
        )),
        None => checks.push(item(
            "tcp-direct",
            "skip",
            "本机直连 TCP",
            "未执行。".into(),
            None,
        )),
    }

    // Exit IP comparison
    match (&obs.exit_ip_proxy, &obs.exit_ip_direct) {
        (Some(proxy), Some(direct)) if proxy == direct => checks.push(item(
            "exit-ip",
            "pass",
            "出口 IP",
            format!("代理出口与本机流量出口一致（{proxy}），流量确实经节点出去。"),
            None,
        )),
        (Some(proxy), Some(direct)) => {
            let (status, suggestion) = if tun && ctx.routing_mode == "global" {
                (
                    "fail",
                    Some("全局模式下两者应一致。检查是否有其他 VPN/代理软件抢占路由，或断开重连 TUN。"),
                )
            } else if tun {
                (
                    "warn",
                    Some("规则模式下出口查询域名可能命中直连规则，属正常现象；切到全局模式再测可确认接管是否完整。"),
                )
            } else {
                (
                    "warn",
                    Some("非 TUN 模式下本机流量不经代理，两者不同属正常。"),
                )
            };
            checks.push(item(
                "exit-ip",
                status,
                "出口 IP",
                format!("代理出口 {proxy}，本机流量出口 {direct}，两者不同。"),
                suggestion,
            ));
        }
        _ => checks.push(item(
            "exit-ip",
            "skip",
            "出口 IP",
            "出口查询未全部成功，无法对比。".into(),
            None,
        )),
    }

    // Node-server loop capture
    if obs.loop_checked_servers == 0 {
        checks.push(item(
            "loop",
            "skip",
            "节点服务器回环",
            "当前配置没有 IP 字面量节点服务器（域名节点由内核引导解析），跳过回环检查。".into(),
            None,
        ));
    } else if obs.loop_captured_servers.is_empty() {
        checks.push(item(
            "loop",
            "pass",
            "节点服务器回环",
            format!(
                "已检查 {} 个节点服务器地址，去往它们的流量都走物理网卡，没有被 TUN 捕获回环。",
                obs.loop_checked_servers
            ),
            None,
        ));
    } else {
        checks.push(item(
            "loop",
            "fail",
            "节点服务器回环",
            format!(
                "去往节点服务器 {} 的流量被 TUN 网卡捕获，内核连自己的节点都要绕进隧道，会导致连不上或极不稳定（Hysteria2/UDP 最明显）。",
                obs.loop_captured_servers.join("、")
            ),
            Some("升级到包含 TUN 路由排除修复的版本（v1.8.1 起自动排除节点服务器 IP）并重连；临时办法是关闭严格路由，或把节点服务器改为域名。"),
        ));
    }

    // MTU
    let mtu_suspect = obs.large_transfer_ok == Some(false) && obs.tcp_proxy_ok == Some(true);
    match (obs.tun_mtu, mtu_suspect) {
        (Some(mtu), _) if mtu > 1500 => checks.push(item(
            "mtu",
            "warn",
            "TUN MTU",
            format!("TUN 网卡 MTU 为 {mtu}，高于常规 1500。大包（QUIC 握手、后量子密钥交换、下载）可能被黑洞吞掉，表现为小请求正常、大流量卡死。"),
            Some("升级到 v1.8.1 或更新版本（TUN MTU 默认 1500）并重连；PPPoE 宽带可进一步降到 1492。"),
        )),
        (_, true) => checks.push(item(
            "mtu",
            "warn",
            "大包传输（MTU 黑洞嫌疑）",
            "小请求成功但大流量下载失败/超时，疑似 MTU 黑洞或节点大包转发异常。".into(),
            Some("把 TUN MTU 设为 1500（PPPoE 为 1492）后重连再测；若仍失败，换节点对比。"),
        )),
        (Some(mtu), false) => checks.push(item(
            "mtu",
            "pass",
            "TUN MTU",
            format!("TUN 网卡 MTU 为 {mtu}，大包传输正常。"),
            None,
        )),
        (None, false) if obs.large_transfer_ok == Some(true) => checks.push(item(
            "mtu",
            "pass",
            "大包传输（MTU）",
            "大流量下载成功，未发现 MTU 黑洞迹象。".into(),
            None,
        )),
        _ => checks.push(item("mtu", "skip", "TUN MTU", "未能读取网卡 MTU 或未完成大包测试。".into(), None)),
    }

    let overall = if checks.iter().any(|c| c.status == "fail") {
        "fail"
    } else if checks.iter().any(|c| c.status == "warn") {
        "warn"
    } else {
        "pass"
    };
    let summary = match overall {
        "pass" => "TUN 自检全部通过：DNS、TCP、UDP、出口与回环均正常。".into(),
        "warn" => "TUN 自检基本可用，但有需要注意的项目，见下方说明。".into(),
        _ => "TUN 自检发现故障，按下方每项的建议处理后重新自检。".into(),
    };
    SelfCheckReport {
        overall,
        summary,
        mode: ctx.mode.clone(),
        core: ctx.core.clone(),
        checks,
    }
}

// ---------------------------------------------------------------------------
// DNS wire helpers (pure encode / answer-count parse) for the UDP probe
// ---------------------------------------------------------------------------

pub fn build_dns_query(id: u16, domain: &str) -> Option<Vec<u8>> {
    let mut packet = Vec::with_capacity(64);
    packet.extend_from_slice(&id.to_be_bytes());
    packet.extend_from_slice(&[0x01, 0x00]); // RD
    packet.extend_from_slice(&[0x00, 0x01]); // QDCOUNT
    packet.extend_from_slice(&[0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    for label in domain.trim_end_matches('.').split('.') {
        if label.is_empty() || label.len() > 63 {
            return None;
        }
        packet.push(label.len() as u8);
        packet.extend_from_slice(label.as_bytes());
    }
    packet.push(0);
    packet.extend_from_slice(&[0x00, 0x01]); // A
    packet.extend_from_slice(&[0x00, 0x01]); // IN
    Some(packet)
}

pub fn dns_answer_count(packet: &[u8], expected_id: u16) -> Option<u16> {
    if packet.len() < 12 {
        return None;
    }
    let id = u16::from_be_bytes([packet[0], packet[1]]);
    if id != expected_id || packet[2] & 0x80 == 0 {
        return None; // not a response to our query
    }
    Some(u16::from_be_bytes([packet[6], packet[7]]))
}

/// Parse `netsh interface ipv4 show subinterfaces` output for one interface.
pub fn parse_subinterface_mtu(output: &str, interface: &str) -> Option<u32> {
    for line in output.lines() {
        let line = line.trim();
        // Columns: MTU  MediaSenseState  Bytes In  Bytes Out  Interface
        let mut parts = line.split_whitespace();
        let Some(mtu) = parts.next().and_then(|v| v.parse::<u32>().ok()) else {
            continue;
        };
        if line.ends_with(interface) {
            return Some(mtu);
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Self-check runner (network probes; each bounded by timeouts)
// ---------------------------------------------------------------------------

async fn probe_dns_system(obs: &mut Observations) {
    let started = std::time::Instant::now();
    match tokio::time::timeout(
        Duration::from_secs(5),
        tokio::net::lookup_host(("www.google.com", 443)),
    )
    .await
    {
        Ok(Ok(mut addrs)) => {
            let first = addrs.next();
            obs.dns_system_ok = Some(first.is_some());
            obs.dns_system_fake_ip = first.map(|a| is_fake_ip(a.ip())).unwrap_or(false);
        }
        _ => obs.dns_system_ok = Some(false),
    }
    obs.dns_system_ms = Some(started.elapsed().as_millis() as u64);
}

async fn probe_dns_udp(obs: &mut Observations) {
    obs.dns_udp_ok = Some(false);
    let Ok(socket) = tokio::net::UdpSocket::bind("0.0.0.0:0").await else {
        return;
    };
    if socket.connect("1.1.1.1:53").await.is_err() {
        return;
    }
    let id = 0x5244u16; // "RD"
    let Some(query) = build_dns_query(id, "www.google.com") else {
        return;
    };
    if socket.send(&query).await.is_err() {
        return;
    }
    let mut buf = [0u8; 512];
    if let Ok(Ok(len)) = tokio::time::timeout(Duration::from_secs(5), socket.recv(&mut buf)).await {
        obs.dns_udp_ok = Some(dns_answer_count(&buf[..len], id).is_some_and(|n| n > 0));
    }
}

fn proxy_client(port: u16, secs: u64) -> Option<reqwest::Client> {
    let proxy = reqwest::Proxy::all(format!("http://127.0.0.1:{port}")).ok()?;
    reqwest::Client::builder()
        .no_proxy()
        .proxy(proxy)
        .timeout(Duration::from_secs(secs))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()
}

async fn probe_tcp_and_large(port: u16, obs: &mut Observations) {
    obs.tcp_proxy_ok = Some(false);
    obs.large_transfer_ok = Some(false);
    let Some(client) = proxy_client(port, 10) else {
        return;
    };
    let started = std::time::Instant::now();
    if let Ok(response) = client
        .get("https://www.gstatic.com/generate_204")
        .send()
        .await
    {
        obs.tcp_proxy_ok =
            Some(response.status().is_success() || response.status().as_u16() == 204);
        obs.tcp_proxy_ms = Some(started.elapsed().as_millis() as u64);
    }
    if obs.tcp_proxy_ok == Some(true) {
        if let Ok(response) = client
            .get("https://speed.cloudflare.com/__down?bytes=262144")
            .send()
            .await
        {
            if response.status().is_success() {
                if let Ok(bytes) = response.bytes().await {
                    obs.large_transfer_ok = Some(bytes.len() >= 200_000);
                }
            }
        }
    }
}

async fn probe_direct(obs: &mut Observations) {
    obs.tcp_direct_ok = Some(
        tokio::time::timeout(
            Duration::from_secs(5),
            tokio::net::TcpStream::connect("1.1.1.1:443"),
        )
        .await
        .map(|r| r.is_ok())
        .unwrap_or(false),
    );
    if let Ok(client) = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .build()
    {
        if let Ok(response) = client.get("https://api.ipify.org").send().await {
            if let Ok(text) = response.text().await {
                let text = text.trim().to_owned();
                if text.parse::<IpAddr>().is_ok() {
                    obs.exit_ip_direct = Some(text);
                }
            }
        }
    }
}

fn probe_loop_capture(ctx: &SelfCheckContext, obs: &mut Observations) {
    for (host, port) in &ctx.node_servers {
        let Ok(ip) = host.parse::<IpAddr>() else {
            continue; // domain nodes are bootstrap-resolved by the core
        };
        if ip.is_loopback() || ip.is_unspecified() {
            continue;
        }
        obs.loop_checked_servers += 1;
        let bind: &str = if ip.is_ipv6() { "[::]:0" } else { "0.0.0.0:0" };
        if let Ok(socket) = std::net::UdpSocket::bind(bind) {
            if socket.connect((ip, *port)).is_ok() {
                if let Ok(local) = socket.local_addr() {
                    if is_tun_local_address(local.ip()) {
                        obs.loop_captured_servers.push(host.clone());
                    }
                }
            }
        }
    }
}

#[cfg(windows)]
fn probe_tun_mtu(ctx: &SelfCheckContext, obs: &mut Observations) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let Some(interface) = ctx.tun_interface.as_deref() else {
        return;
    };
    if let Ok(output) = std::process::Command::new("netsh.exe")
        .args(["interface", "ipv4", "show", "subinterfaces"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    {
        let text = String::from_utf8_lossy(&output.stdout);
        obs.tun_mtu = parse_subinterface_mtu(&text, interface);
    }
}

#[cfg(not(windows))]
fn probe_tun_mtu(_ctx: &SelfCheckContext, _obs: &mut Observations) {}

pub async fn run_tun_self_check(ctx: SelfCheckContext, port: u16) -> SelfCheckReport {
    let mut obs = Observations::default();
    probe_loop_capture(&ctx, &mut obs);
    probe_tun_mtu(&ctx, &mut obs);
    // Run the network probes concurrently; each has its own timeout so the
    // whole check stays bounded (~15s worst case).
    let (mut a, mut b, mut c, mut d) = (
        Observations::default(),
        Observations::default(),
        Observations::default(),
        Observations::default(),
    );
    tokio::join!(
        probe_dns_system(&mut a),
        probe_dns_udp(&mut b),
        probe_tcp_and_large(port, &mut c),
        probe_direct(&mut d),
    );
    obs.dns_system_ok = a.dns_system_ok;
    obs.dns_system_fake_ip = a.dns_system_fake_ip;
    obs.dns_system_ms = a.dns_system_ms;
    obs.dns_udp_ok = b.dns_udp_ok;
    obs.tcp_proxy_ok = c.tcp_proxy_ok;
    obs.tcp_proxy_ms = c.tcp_proxy_ms;
    obs.large_transfer_ok = c.large_transfer_ok;
    obs.tcp_direct_ok = d.tcp_direct_ok;
    obs.exit_ip_direct = d.exit_ip_direct;
    if let Ok(detail) = crate::probes::check_exit_ip_detail(port).await {
        obs.exit_ip_proxy = Some(detail.ip);
    }
    evaluate(&ctx, &obs)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(enabled: bool, expected: bool, engaged: bool) -> KillSwitchState {
        KillSwitchState {
            enabled,
            session_expected: expected,
            engaged,
        }
    }

    #[test]
    fn kill_switch_engages_only_when_enabled_expected_and_not_engaged() {
        let (_, action) = decide(
            state(true, true, false),
            KillSwitchEvent::CoreDiedUnexpectedly,
        );
        assert_eq!(action, KillSwitchAction::Engage);
        for s in [
            state(false, true, false),
            state(true, false, false),
            state(true, true, true),
        ] {
            let (_, action) = decide(s, KillSwitchEvent::CoreDiedUnexpectedly);
            assert_eq!(action, KillSwitchAction::None, "{s:?}");
        }
    }

    #[test]
    fn kill_switch_releases_on_stop_abandon_exit_recovery_and_disable() {
        for event in [
            KillSwitchEvent::IntentionalStop,
            KillSwitchEvent::SessionAbandoned,
            KillSwitchEvent::AppExit,
            KillSwitchEvent::CoreHealthy,
            KillSwitchEvent::SetEnabled(false),
        ] {
            let (next, action) = decide(state(true, true, true), event);
            assert_eq!(action, KillSwitchAction::Release, "{event:?}");
            if event != KillSwitchEvent::CoreHealthy {
                assert!(!next.session_expected || !next.enabled, "{event:?}");
            }
        }
        // Nothing engaged -> nothing to release.
        let (_, action) = decide(state(true, true, false), KillSwitchEvent::IntentionalStop);
        assert_eq!(action, KillSwitchAction::None);
    }

    #[test]
    fn block_ranges_v4_exclude_private_loopback_and_node() {
        let node = Ipv4Addr::new(203, 0, 114, 7);
        let ranges = block_ranges_v4(&[node]);
        let contains = |ip: Ipv4Addr| {
            let v = u32::from(ip);
            ranges
                .iter()
                .any(|(a, b)| u32::from(*a) <= v && v <= u32::from(*b))
        };
        assert!(!contains(node), "node server must stay reachable");
        assert!(!contains(Ipv4Addr::new(127, 0, 0, 1)));
        assert!(!contains(Ipv4Addr::new(192, 168, 1, 1)));
        assert!(!contains(Ipv4Addr::new(10, 0, 0, 5)));
        assert!(
            !contains(Ipv4Addr::new(198, 18, 0, 1)),
            "fake-ip range excluded"
        );
        assert!(contains(Ipv4Addr::new(8, 8, 8, 8)), "public DNS blocked");
        assert!(contains(Ipv4Addr::new(1, 1, 1, 1)));
        assert!(
            contains(Ipv4Addr::new(203, 0, 114, 8)),
            "neighbour of node blocked"
        );
        // Ranges are sorted, disjoint and reasonably few for netsh.
        assert!(ranges.len() < 40, "{}", ranges.len());
        for pair in ranges.windows(2) {
            assert!(u32::from(pair[0].1) < u32::from(pair[1].0));
        }
    }

    #[test]
    fn block_ranges_v6_exclude_local_and_node() {
        let node: Ipv6Addr = "2001:db9::7".parse().unwrap();
        let ranges = block_ranges_v6(&[node]);
        let contains = |ip: Ipv6Addr| {
            let v = u128::from(ip);
            ranges
                .iter()
                .any(|(a, b)| u128::from(*a) <= v && v <= u128::from(*b))
        };
        assert!(!contains(node));
        assert!(!contains(Ipv6Addr::LOCALHOST));
        assert!(!contains("fe80::1".parse().unwrap()));
        assert!(!contains("fd00::1".parse().unwrap()));
        assert!(contains("2606:4700:4700::1111".parse().unwrap()));
        assert!(ranges.len() < 40);
    }

    #[test]
    fn node_endpoints_extracted_from_both_cores_without_credentials() {
        let singbox = serde_json::json!({
            "outbounds": [
                {"type":"selector","tag":"proxy","outbounds":["node-0"]},
                {"type":"vless","tag":"node-0","server":"192.0.2.10","server_port":443,"uuid":"secret"},
                {"type":"direct","tag":"direct"}
            ],
            "endpoints": [{"type":"wireguard","peers":[{"address":"node.example.test","port":51820,"public_key":"secret"}]}]
        });
        let endpoints = node_server_endpoints(&singbox);
        assert_eq!(
            endpoints,
            vec![
                ("192.0.2.10".to_string(), 443),
                ("node.example.test".to_string(), 51820)
            ]
        );
        let mihomo = serde_json::json!({
            "proxies": [
                {"name":"A","type":"hysteria2","server":"198.51.100.9","port":8443,"password":"secret"},
                {"name":"B","type":"direct"}
            ]
        });
        assert_eq!(
            node_server_endpoints(&mihomo),
            vec![("198.51.100.9".to_string(), 8443)]
        );
        assert!(node_server_endpoints(&serde_json::json!({})).is_empty());
    }

    #[test]
    fn dns_query_roundtrip_and_answer_parsing() {
        let query = build_dns_query(0x1234, "www.google.com").unwrap();
        assert_eq!(&query[0..2], &[0x12, 0x34]);
        assert!(build_dns_query(1, "bad..name").is_none());
        let mut response = query.clone();
        response[2] = 0x81;
        response[3] = 0x80;
        response[6] = 0;
        response[7] = 2;
        assert_eq!(dns_answer_count(&response, 0x1234), Some(2));
        assert_eq!(dns_answer_count(&response, 0x9999), None);
        assert_eq!(
            dns_answer_count(&query, 0x1234),
            None,
            "query is not a response"
        );
    }

    #[test]
    fn fake_ip_and_tun_local_detection() {
        assert!(is_fake_ip("198.18.0.5".parse().unwrap()));
        assert!(is_fake_ip("198.19.255.1".parse().unwrap()));
        assert!(!is_fake_ip("198.20.0.1".parse().unwrap()));
        assert!(is_tun_local_address("172.28.254.1".parse().unwrap()));
        assert!(is_tun_local_address("198.18.0.1".parse().unwrap()));
        assert!(!is_tun_local_address("192.168.1.20".parse().unwrap()));
        assert!(is_tun_local_address("fdfe:dcba:9876::1".parse().unwrap()));
    }

    #[test]
    fn parse_mtu_from_netsh_output() {
        let output = "\n   MTU  MediaSenseState   Bytes In  Bytes Out  Interface\n------  ---------------  ---------  ---------  -------------\n  1500                1          0          0  Ethernet\n  9000                1       1234       5678  RelayDesk-abc123\n";
        assert_eq!(
            parse_subinterface_mtu(output, "RelayDesk-abc123"),
            Some(9000)
        );
        assert_eq!(parse_subinterface_mtu(output, "Missing"), None);
    }

    fn healthy_obs() -> Observations {
        Observations {
            dns_system_ok: Some(true),
            dns_system_fake_ip: true,
            dns_system_ms: Some(12),
            dns_udp_ok: Some(true),
            tcp_proxy_ok: Some(true),
            tcp_proxy_ms: Some(80),
            tcp_direct_ok: Some(true),
            exit_ip_proxy: Some("203.0.114.7".into()),
            exit_ip_direct: Some("203.0.114.7".into()),
            loop_captured_servers: vec![],
            loop_checked_servers: 1,
            tun_mtu: Some(1500),
            large_transfer_ok: Some(true),
        }
    }

    fn tun_ctx(routing: &str) -> SelfCheckContext {
        SelfCheckContext {
            mode: "tun".into(),
            core: "sing-box".into(),
            routing_mode: routing.into(),
            tun_interface: Some("RelayDesk-test".into()),
            node_servers: vec![("203.0.114.7".into(), 443)],
        }
    }

    #[test]
    fn evaluate_healthy_tun_passes() {
        let report = evaluate(&tun_ctx("global"), &healthy_obs());
        assert_eq!(report.overall, "pass");
        assert!(report.checks.iter().all(|c| c.status == "pass"));
    }

    #[test]
    fn evaluate_loop_capture_and_udp_failure_are_failures_with_suggestions() {
        let mut obs = healthy_obs();
        obs.loop_captured_servers = vec!["203.0.114.7".into()];
        obs.dns_udp_ok = Some(false);
        let report = evaluate(&tun_ctx("global"), &obs);
        assert_eq!(report.overall, "fail");
        let loop_item = report.checks.iter().find(|c| c.id == "loop").unwrap();
        assert_eq!(loop_item.status, "fail");
        assert!(loop_item.suggestion.as_deref().unwrap().contains("v1.8.1"));
    }

    #[test]
    fn evaluate_mtu_black_hole_and_exit_mismatch_severity_by_mode() {
        let mut obs = healthy_obs();
        obs.tun_mtu = Some(9000);
        obs.exit_ip_direct = Some("198.51.100.2".into());
        // Rule mode: exit mismatch is only a warning.
        let report = evaluate(&tun_ctx("rule"), &obs);
        assert_eq!(report.overall, "warn");
        assert_eq!(
            report.checks.iter().find(|c| c.id == "mtu").unwrap().status,
            "warn"
        );
        // Global mode: exit mismatch is a failure.
        let report = evaluate(&tun_ctx("global"), &obs);
        assert_eq!(report.overall, "fail");
        // Large-transfer failure with small-request success => MTU suspect.
        let mut obs = healthy_obs();
        obs.tun_mtu = None;
        obs.large_transfer_ok = Some(false);
        let report = evaluate(&tun_ctx("global"), &obs);
        assert_eq!(
            report.checks.iter().find(|c| c.id == "mtu").unwrap().status,
            "warn"
        );
    }

    #[test]
    fn evaluate_non_tun_mode_warns() {
        let mut ctx = tun_ctx("rule");
        ctx.mode = "system".into();
        let report = evaluate(&ctx, &healthy_obs());
        assert_eq!(report.overall, "warn");
        assert_eq!(report.checks[0].id, "mode");
    }
}
