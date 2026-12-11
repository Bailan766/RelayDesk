# RelayDesk 1.8.1

RelayDesk 1.8.1 修复 TUN 模式下部分节点无法连接的问题（系统代理正常、开启 TUN 后超时）：

- **TUN 路由排除节点服务器**：生成 TUN 配置时，自动把 IP 字面量的节点服务器加入路由排除（Mihomo 的 `route-exclude-address` / sing-box 的 `route_exclude_address`），避免 TUN 的自动路由把内核自己连节点服务器的流量捕获回虚拟网卡形成回环；Hysteria2 等 UDP 协议和 IP 直连节点受影响最明显。Mihomo 原配置里已有的合法排除项会被保留合并。
- **TUN MTU**：默认 MTU 改为 1500（Mihomo 原配置在合理范围内设置的 MTU 会被保留），避免内核 9000 巨帧默认值在不支持的链路上黑洞 QUIC、后量子密钥交换等大握手包。
- **TUN 协议栈设置生效**：sing-box 节点模式下，设置页的 TUN 协议栈（mixed / system / gvisor）此前被丢弃，现在会真正写入 TUN 入站配置。
- **VLESS encryption 提示**：节点模式遇到 `mlkem768x25519plus` 等 encryption 节点时，明确提示改用 Mihomo 原配置模式（Mihomo 内核支持该加密层）。
