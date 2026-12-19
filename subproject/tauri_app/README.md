# AgentHub · Tauri（Rust 后端）版

`tauri_app` 是 AgentHub 的 **Tauri 2** 实现：原来的 Electron 主进程逻辑（`src/*.js`）全部用 **Rust** 重写，
界面（`renderer/`：xterm.js + 原生 HTML/CSS/JS）原样保留，只把 `window.api` 换成 Tauri 的 `invoke` 桥
（`renderer/tauri-api.js`，接口与 Electron 版 `preload.js` 完全一致）。

数据目录仍然是 `%APPDATA%\AgentHub\`（`agenthub.json` / `sessions.json`），和 Electron 版**共用同一份配置**。

## 架构

```
renderer/                       前端（复用 Electron 版，xterm.js 放 vendor/）
  index.html
  tauri-api.js                  window.api 桥：Tauri invoke / event → 原有 preload 接口
  app/*.js  styles/theme.css
src-tauri/                      Rust 后端（Tauri 2）
  Cargo.toml  build.rs  tauri.conf.json  capabilities/default.json
  icons/icon.ico
  src/
    main.rs                     Tauri 入口 + 全部 IPC command + 手机服务生命周期
    store.rs                    agenthub.json：设置/备注/项目/模板/固定启动项/供应商/用量账本
    suppliers.rs                calamine 读 llm_supplier.xlsx（模型供应商/智能体参数/定时脚本）
    migrate.rs                  cmd manager 数据扫描（供应商/模板/项目/备注）
    commands.rs                 构建 CLI 命令、环境变量、--settings 文件、hooks、.cmd 垫片包装脚本
    sessions.rs                 portable-pty（ConPTY）会话管理：启动/原地恢复/换供应商重启/持久化
    history.rs                  读 Claude / Codex transcript（对话回溯、hasConversation）
    usage.rs                    用量统计（~/.claude/projects + ~/.codex/sessions 的 jsonl）
    quota.rs                    套餐余量查询（/v1/coding_plan/remains）
    notify.rs                   Bark / ntfy / webhook 推送
    remote.rs + panel.html      手机联动 HTTP 服务（axum）：控制台、SSE、命令、hooks、ntfy 轮询
    util.rs                     时间/随机 id/JSON 取值等小工具
```

## 构建

环境要求：Rust 工具链（Windows 上 MSVC 或 MSYS2 UCRT64 的 GNU 工具链均可）+ WebView2 Runtime（Win11 自带）。

```powershell
# 在 subproject/tauri_app/src-tauri 下
cargo build --release
# 产物：src-tauri/target/release/agenthub.exe
```

用 MSYS2 的 Rust（未加入全局 PATH 时）：

```powershell
$env:PATH = "D:\msys64\ucrt64\bin;$env:PATH"
cargo build --release --manifest-path subproject/tauri_app/src-tauri/Cargo.toml
```

## 和 Electron 版的对应关系

| Electron（`subproject/electron_app`） | Tauri（本目录） |
|---|---|
| `main.js`（IPC / 窗口 / 单实例） | `src-tauri/src/main.rs`（Tauri command + single-instance 插件） |
| `preload.js` | `renderer/tauri-api.js` |
| `src/store.js` | `src-tauri/src/store.rs` |
| `src/suppliers.js` | `src-tauri/src/suppliers.rs`（SheetJS → calamine） |
| `src/migrate.js` | `src-tauri/src/migrate.rs` |
| `src/commands.js` | `src-tauri/src/commands.rs` |
| `src/sessions.js` | `src-tauri/src/sessions.rs`（node-pty → portable-pty） |
| `src/history.js` | `src-tauri/src/history.rs` |
| `src/usage.js` | `src-tauri/src/usage.rs` |
| `src/quota.js` | `src-tauri/src/quota.rs` |
| `src/notify.js` | `src-tauri/src/notify.rs`（fetch → reqwest） |
| `src/remote.js` | `src-tauri/src/remote.rs`（node:http → axum，SSE 用 broadcast） |

## 说明

- Windows 上 npm 全局 CLI（`claude` / `codex`）是 `.cmd` 垫片，CreateProcess 不能直接执行；
  `commands.rs` 会写一个一次性的 `launch-<hash>.cmd` 包装脚本，再由 `cmd.exe /d /c <脚本>` 拉起，
  避免 portable-pty 的参数重引用把 `.cmd` 参数搞坏。
- 手机联动 / 推送 / 供应商 / 用量 / 套餐余量 / cmd manager 导入等行为与 Electron 版一致。
- 端到端自测脚本：`output/test-e2e.mjs`（通过 WebView2 远程调试 + 手机控制台 HTTP 接口验证）。
