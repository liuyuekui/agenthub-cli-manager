# 参与 AgentHub

感谢你愿意动手！这份文档说明本地怎么跑起来、改完怎么自检、提交怎么写。

## 本地跑起来

```bash
# 1. 编译（应用本体在 subproject/tauri_app）
npm run build

# 2. 起
npm run dev
```

Windows 也可以直接双击根目录的 `run.bat`：没编译过就自动编译，然后启动。

> 需要 Rust 工具链（[rustup.rs](https://rustup.rs)）+ WebView2 Runtime
> （Windows 11 自带，Windows 10 需另装 Edge WebView2）。

## 代码在哪

| 目录 | 内容 |
|---|---|
| `subproject/tauri_app/src-tauri/src/main.rs` | Tauri 入口、全部 IPC command、手机服务生命周期 |
| `subproject/tauri_app/src-tauri/src/store.rs` | 持久化：设置 / 备注 / 工程目录 / 供应商 / 用量账本 |
| `subproject/tauri_app/src-tauri/src/sessions.rs` | 会话管理（portable-pty / ConPTY）：启动、原地恢复、换供应商重启 |
| `subproject/tauri_app/src-tauri/src/commands.rs` | 命令拼装、环境变量、`--settings` 文件、hooks、`.cmd` 垫片包装 |
| `subproject/tauri_app/src-tauri/src/suppliers.rs` | 读 `llm_supplier.xlsx`（calamine） |
| `subproject/tauri_app/src-tauri/src/migrate.rs` | cmd manager 数据扫描（供应商 / 模板 / 目录 / 备注） |
| `subproject/tauri_app/src-tauri/src/history.rs` | 读 Claude / Codex transcript（对话回溯） |
| `subproject/tauri_app/src-tauri/src/usage.rs` | API Token 用量统计 |
| `subproject/tauri_app/src-tauri/src/quota.rs` | 套餐余量查询 |
| `subproject/tauri_app/src-tauri/src/notify.rs` | Bark / ntfy / webhook 推送 |
| `subproject/tauri_app/src-tauri/src/remote.rs` | 手机联动 HTTP 服务（axum + SSE） |
| `subproject/tauri_app/renderer/` | 界面（原生 ES Module + 手写 CSS + xterm.js） |
| `subproject/tauri_app/renderer/tauri-api.js` | `window.api` 桥：Tauri invoke / event → 前端接口 |
| `subproject/tauri_app/input/` | 配置与素材（默认值、快捷键说明） |
| `subproject/tauri_app/output/` | 构建与测试脚本（端到端自测、图标、快捷方式） |
| `docs/design.md` | 设计说明：架构、每个坑是怎么填的 |
| `docs/mobile.md` | iPhone 联动方案 |

后端是 Rust（tokio + portable-pty + calamine + axum + reqwest），前端是原生 ES Module —— 别混着写。

> 原 Electron（JavaScript 主进程）实现保留在 `electron` 分支，需要对照时
> `git checkout electron` 就能看。

## 改完自检

```bash
# 渲染层语法检查 + Rust 编译检查
npm run check

# 端到端自测（起一个临时实例，34 项断言：PTY 往返、手机接口、SSE、供应商、配额…）
npm run e2e
```

涉及界面的改动，请手动跑一遍；`output/` 下的 `test-e2e.mjs` 会覆盖大部分交互路径。

## 提交信息

用中文或英文都行，格式参考 Conventional Commits：

```
feat: 会话支持原地恢复
fix: 粘贴大段文本时不再卡顿
docs: 补上手机联动的配置说明
```

## 几条约定

- **不要提交任何密钥**：API token、Bark 设备码、用户配置（`%APPDATA%\AgentHub\agenthub.json`）
  一律不进仓库，`.gitignore` 已经挡了一部分，提交前再自己扫一眼。
- 改动会话相关逻辑时，注意 `sessions.json` 的存档格式（向后兼容）。
- 界面文案保持中文；图标统一用控制系统符号那一套（见 `docs/design.md`）。
- **Windows 上 npm 全局 CLI（`claude` / `codex`）是 `.cmd` 垫片**，CreateProcess 不能直接执行。
  `commands.rs` 会写一个一次性的 `launch-<hash>.cmd` 包装脚本再由 `cmd.exe /d /c` 拉起 ——
  改这块时别退回「直接传 `.cmd` 路径」，portable-pty 的参数重引用会把参数搞坏。

## 报告问题

用 issue 模板：bug 走「问题反馈」，想法走「功能建议」。
贴日志时请把 token 之类的打码掉。
