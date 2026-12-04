# v2.0.0 改造续接入口

2026-12-04：当前改造副本位于 D:/RelayDesk-v2.0-transaction/MODIFIED_FILE，GitHub 分支 codex/relaydesk-v2，原 D:/RelayDesk 保持基线字节不变。一次性交付合同见 V2-IMPLEMENTATION-CONTRACT.md，当前验收与阻塞见 V2-TEST-REPORT.md，恢复说明见 V2-RECOVERY.md。下面的 1.8.0 交接内容是历史记录，不能作为当前版本的验收证明。

# RelayDesk 项目交接报告

记录日期：2026-11-28。本文描述 `v1.8.0` 的产品架构与待继续推进的事项。

## 版本与交付

- 仓库：`Bailan766/RelayDesk`，默认分支为 `main`。
- 版本：`1.8.0`（[tauri.conf.json](../src-tauri/tauri.conf.json)、[package.json](../package.json)、[Cargo.toml](../src-tauri/Cargo.toml)）。
- 产物：Windows x64 安装版和便携版，由 [Windows 工作流](../.github/workflows/windows.yml) 构建；非带 `-` 后缀的 `v*` 标签自动发布为正式 Release。CI 强制校验 `cargo fmt --check` 与 `cargo test --locked`。
- 固定内核：sing-box `1.15.0-alpha.14` 和 Mihomo `1.19.34`。

## 架构与入口

前端使用 React、TypeScript 和 Tauri 2，Windows 后端使用 Rust。随包的 sing-box 和 Mihomo 作为独立进程运行。

| 模块 | 职责 |
| --- | --- |
| [src/main.tsx](../src/main.tsx) | 应用主控、会话生命周期、延迟择优调度、规则应用验证、托盘与主题同步。 |
| [src/pages/OverviewPage.tsx](../src/pages/OverviewPage.tsx)、[src/components/ConnectionWorkbench.tsx](../src/components/ConnectionWorkbench.tsx) | 概览连接控制条、连接工作台（链路路径、节点选线策略、本次操作记录）与实时流量面板。 |
| [src/pages/NodesPage.tsx](../src/pages/NodesPage.tsx)、[src/MihomoGroups.tsx](../src/MihomoGroups.tsx) | 节点筛选/重置、主从式「线路检查」Inspector、Mihomo 策略组与组内测速。 |
| [src/components/RuleWorkflow.tsx](../src/components/RuleWorkflow.tsx)、[src/components/RulesEditor.tsx](../src/components/RulesEditor.tsx) | 分流工作台（变更摘要、目标去向对比、应用并验证连接）、规则编辑与命中定位。 |
| [src/workbench.ts](../src/workbench.ts) | 选线冷却/择优判定、路由快照解析、规则变更统计与去向预览纯函数。 |
| [src/pages/SubscriptionsPage.tsx](../src/pages/SubscriptionsPage.tsx)、[src/components/ImportModal.tsx](../src/components/ImportModal.tsx) | 多订阅管理、自动刷新周期、自定义请求与导入弹窗。 |
| [src/pages/DiagnosticsPage.tsx](../src/pages/DiagnosticsPage.tsx)、[src/components/UnlockTests.tsx](../src/components/UnlockTests.tsx) | 网站连通性、DNS 观测、下载测速、脱敏日志与流媒体/AI 解锁探测。 |
| [src/components/SettingsPage.tsx](../src/components/SettingsPage.tsx) | 外观主题、自启、入口、Allow LAN、Bypass、管理员重启、节点选线策略与 Mihomo 容灾设置。 |
| [src/subscription.ts](../src/subscription.ts)、[src/outbound.ts](../src/outbound.ts) | 订阅解析（含 Hysteria2 证书固定）、兼容字段映射与支持情况判定。 |
| [src/workspace.ts](../src/workspace.ts)、[src/useWorkspace.ts](../src/useWorkspace.ts) | 多订阅持久化、选线策略迁移、延迟缓存、扩展桌面设置与自动刷新。 |
| [src-tauri/src/main.rs](../src-tauri/src/main.rs) | Tauri 命令、增强托盘菜单、开机自启、提权重启与订阅下载。 |
| [src-tauri/src/network.rs](../src-tauri/src/network.rs) | 网络工作进程、自适应 IPv6 TUN 启停、Allow LAN、服务桥接与路由恢复。 |
| [src-tauri/src/service.rs](../src-tauri/src/service.rs) | Windows 常驻后台服务 `RelayDeskTunService`、命名管道与目录 ACL 隔离。 |
| [src-tauri/src/supervisor.rs](../src-tauri/src/supervisor.rs) | 会话状态、内核恢复、连接控制、测速接口与自动换线。 |
| [src-tauri/src/mihomo.rs](../src-tauri/src/mihomo.rs) | Mihomo 原配置准备、LAN 选项与策略恢复。 |
| [src-tauri/src/system_proxy.rs](../src-tauri/src/system_proxy.rs) | Windows 系统代理与自定义 Bypass 列表设置和恢复。 |
| [src-tauri/src/storage.rs](../src-tauri/src/storage.rs) | SQLite 工作区数据和 Windows DPAPI 加密。 |
| [src-tauri/src/probes.rs](../src-tauri/src/probes.rs) | 下载测速、出口 IP、服务解锁、单实例 Clash API 批量测速会话与 TCP 握手测速。 |
| [src-tauri/src/telemetry.rs](../src-tauri/src/telemetry.rs) | 实时流量、连接断开、脱敏日志流与延迟探测。 |

## 仍需持续完善

1. **Windows TUN 服务与安装期集成**：当前已实现 `RelayDeskTunService` 免 UAC 后台服务（支持命名管道、SDDL 权限隔离、自愈与 IPv6 禁用环境自适应回退）；后续可继续完善安装器内一键预装服务与多用户会话令牌隔离（参考 [OPEN_SOURCE_BENCHMARK.md](OPEN_SOURCE_BENCHMARK.md)）。
2. **极端网络环境实测**：补充休眠唤醒、Wi-Fi/有线切换、应用自带 DoH 与大型 Mihomo 远程规则集的长时压测。
3. **代码签名与多平台**：当前安装包未进行 Authenticode 签名；macOS/Linux 需要各自平台打包与权限适配。
