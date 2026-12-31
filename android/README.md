# RelayDesk Android

安卓代理客户端，对标 FlClash / sing-box 官方。路线：Kotlin + VpnService + sing-box libbox。

## 内核（阶段1 已接）

- 内核：sing-box libbox，进程内运行。桌面版随包 1.15.0-alpha.14（预览版），
  安卓继承稳定线：上游稳定 1.14.12，预编译 AAR 暂取社区镜像
  singbox-android/libbox 1.14.10（`scripts/libbox.version` 固定版本+sha256）。
  正式发布前跑 `scripts/build-libbox.sh` 从 SagerNet 源码自建。
- 真接管：`RelayVpnService` 前台服务 + TUN 入站 `auto_route/strict_route`，
  `RelayPlatform.openTun` 用 VpnService.Builder 建 TUN（地址/路由/DNS/分应用），
  出站 socket 经 `protect()` 绕开 TUN，默认网络变化经 NetworkCallback 上报内核。
- 共享桌面格式：粘贴 vless/vmess/trojan/ss/hysteria2/tuic 分享链接、多行或
  Base64 订阅文本、或桌面版 `src/outbound.ts` 编译出的 outbound JSON，
  `core/ConfigBuilder.kt` 转成同一 sing-box 配置（selector + TUN + DNS hijack）。
- UI：原生 View（无 Compose），粘贴节点、校验配置（Libbox.checkConfig）、连接/断开，
  显示内核版本。节点文本存 SharedPreferences。

## 构建

```sh
scripts/fetch-libbox.sh   # 下载 libbox.aar 到 app/libs/（不进 git）
./gradlew :app:assembleDebug   # 或 CI，见 ci/android.yml
```

默认只打 arm64-v8a。CI workflow 在 `ci/android.yml`，连接器推不了
`.github/workflows/`，需手动复制过去启用。

## 阶段

0骨架 ✓ / 1集成libbox单节点TUN ✓（代码+APK，未真机验证）/
2订阅节点评分 / 3分应用/规则/统计 / 4签名发布同步。

真机未验证：首次连接需在真机确认 VPN 授权、TUN 路由、DNS 与断连恢复。
