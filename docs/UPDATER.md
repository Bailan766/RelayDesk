# 签名自动更新（Tauri Updater）

RelayDesk 2.0 起，应用内更新优先走 Tauri updater 插件的签名通道；旧的
GitHub API 检查 + SHA-256 校验安装保留为兜底（签名清单不存在时自动回退）。

## 工作原理

- `src-tauri/tauri.conf.json` 的 `plugins.updater` 配置了公钥与端点
  `https://github.com/Bailan766/RelayDesk/releases/latest/download/latest.json`，
  Windows 安装模式为 `passive`（静默覆盖安装后自动重启）。
- 基础配置里 `bundle.createUpdaterArtifacts` 为 `false`，所以 PR 与本地构建
  不需要任何密钥。只有推送 `v*` 标签时，`.github/workflows/windows.yml`
  才通过 `--config` 打开该选项并用密钥签名，产出
  `relaydesk-windows-x64-setup.exe.sig` 与 `latest.json`，随 Release 一起发布。
- 客户端下载后先验签再安装；签名不匹配会拒绝安装。

## 密钥（发布前必须完成）

密钥对已在本地生成：

- 公钥已写入 `tauri.conf.json`（可公开）。
- 私钥只保存在仓库根目录的 `.updater-key.local`，已被 `.gitignore` 忽略，
  **绝不能提交或外传**。私钥丢失后，已发布客户端将无法再接受签名更新，
  只能让用户手动下载新版本（新公钥随新版本下发）。

发布 2.0 前，把私钥内容配置为 GitHub 仓库 Secret：

1. 打开仓库 Settings → Secrets and variables → Actions → New repository secret。
2. 名称 `TAURI_SIGNING_PRIVATE_KEY`，值粘贴 `.updater-key.local` 的全部内容。
3. 当前私钥无密码，`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 可不设置；
   若日后用 `npx tauri signer generate` 重新生成带密码的密钥，
   需同步更新公钥、两个 Secret，并注意旧客户端无法验新签名。

标签构建在缺少 `TAURI_SIGNING_PRIVATE_KEY` 时会直接失败，避免发布一个
客户端无法验签的 Release。

## latest.json 格式

CI 生成的清单形如：

```json
{
  "version": "2.0.0",
  "notes": "……RELEASE_NOTES.md 内容……",
  "pub_date": "2026-12-12T00:00:00Z",
  "platforms": {
    "windows-x86_64": {
      "signature": "…….sig 文件内容……",
      "url": "https://github.com/Bailan766/RelayDesk/releases/download/v2.0.0/relaydesk-windows-x64-setup.exe"
    }
  }
}
```

注意 `version` 不带 `v` 前缀，且必须与应用内版本号一致，否则客户端
会反复提示同一版本更新。
