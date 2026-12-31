# RelayDesk Rust UI（实验分支 rust-ui）

Win版纯Rust UI重构骨架，关联 issue #26。不动 main 现有 Tauri+React 功能。

- 路线：Slint 主候选 / egui 对照原型，阶段1实测后定稿（见 #26 选型表）
- 本骨架：egui/eframe 最小窗口（侧栏+节点列表假数据+设置开关），先验证构建链与包体积
- 内核：保留 sing-box/Mihomo 外部进程，只重写调度层（relaydesk-core），不全量重写代理内核（见 #26 评论）
- 构建：`cargo run --release`（需 Rust stable；Windows 真机未验证）
