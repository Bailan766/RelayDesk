// RelayDesk Rust UI skeleton (issue #26, stage 0)
// egui prototype: sidebar + node list (fake data) + settings toggle.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

struct App {
    page: Page,
    connected: bool,
    allow_lan: bool,
    nodes: Vec<(String, u32)>,
}
#[derive(PartialEq)]
enum Page { Nodes, Settings, Logs }

impl Default for App {
    fn default() -> Self {
        Self {
            page: Page::Nodes,
            connected: false,
            allow_lan: false,
            nodes: (1..=20).map(|i| (format!("节点 {i:02}"), 30 + i * 7)).collect(),
        }
    }
}

impl eframe::App for App {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        egui::SidePanel::left("nav").resizable(false).show(ctx, |ui| {
            ui.heading("RelayDesk");
            ui.separator();
            ui.selectable_value(&mut self.page, Page::Nodes, "节点");
            ui.selectable_value(&mut self.page, Page::Settings, "设置");
            ui.selectable_value(&mut self.page, Page::Logs, "日志");
            ui.separator();
            if ui.button(if self.connected { "断开" } else { "连接" }).clicked() {
                self.connected = !self.connected;
            }
            ui.label(if self.connected { "已连接" } else { "未连接" });
        });
        egui::CentralPanel::default().show(ctx, |ui| match self.page {
            Page::Nodes => {
                ui.heading("节点");
                egui::ScrollArea::vertical().show(ui, |ui| {
                    for (name, ms) in &self.nodes {
                        ui.horizontal(|ui| {
                            ui.label(name);
                            ui.label(format!("{ms} ms"));
                        });
                    }
                });
            }
            Page::Settings => {
                ui.heading("设置");
                ui.checkbox(&mut self.allow_lan, "Allow LAN");
            }
            Page::Logs => {
                ui.heading("日志");
                ui.label("（骨架占位，阶段3接 supervisor 日志）");
            }
        });
    }
}

fn main() -> eframe::Result {
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default().with_inner_size([1100.0, 720.0]),
        ..Default::default()
    };
    eframe::run_native("RelayDesk", options, Box::new(|_| Ok(Box::<App>::default())))
}
