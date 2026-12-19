# 更新日志

本文件记录 AgentHub 的主要变化。
格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [未发布]

### 新增

- **Tauri 2 + Rust 后端实现**（`subproject/tauri_app`）：Electron 主进程的 10 个模块
  （store / suppliers / migrate / commands / sessions / history / usage / quota / notify / remote）
  全部用 Rust 重写（portable-pty、calamine、axum、reqwest），渲染层（xterm.js + 原生 JS/CSS）原样复用，
  通过 `renderer/tauri-api.js` 提供与 `preload.js` 完全一致的 `window.api`；
  与 Electron 版共用 `%APPDATA%\AgentHub\` 数据目录。
- 端到端自测脚本 `subproject/tauri_app/output/test-e2e.mjs`（WebView2 远程调试 + 手机控制台 HTTP 接口）。

### 修复

- 编辑模型供应商后 `state.providers` 未同步，导致「新增会话」弹窗里看不到刚加的模型（需重启才出现）。

## [0.1.0] - 2026-12-09

首个可用版本。

### 新增

- **多会话并行**：每个会话一个独立 ConPTY 伪终端，跑 Claude Code / Codex / 命令窗口
- **内嵌终端**：xterm.js 渲染，ANSI 颜色、字号、滚屏正常；**中文输入法开箱即用**
  （组字就地显示，不重蹈原版 cmd manager「不显示拼音、退格误删汉字」的覆辙）
- **活动时间线**：甘特图看每个会话什么时候在跑、跑了多久，按模型上色、时间尺度可切换
- **对话回溯**：直接读 CLI 自己的 transcript（`~/.claude/projects/**.jsonl`、`~/.codex/sessions/**.jsonl`）
- **会话持久化**：退出 App 再打开，会话、备注、对话历史与终端输出都还在
- **原地恢复**：点开已退出的旧会话就是**接着上次的对话继续**（会话 ID 不变、不是重开一个）
- **多家 API 供应商**：每家独立端点 / token / 模型，颜色同步到甘特图与用量图
- **会话内切换模型**：同供应商走 `/model` 不打断；换供应商原地重启并继承原会话
- **API Token 用量 + 套餐余量**：按模型 / 按天统计；查供应商的 coding_plan 剩余额度
- **手机联动**：Bark / ntfy / webhook 推送 + 手机控制面板（看输出、答问题、下一步指令）
- **推送策略**：默认关闭，按会话单独开启；任务级 / 对话级两种粒度
- **一键启动**：固定图标点一下就起；任务栏快捷方式（点图标直接启动，不闪黑框）
- **cmd manager 数据迁移**：一键导入模型供应商、会话模板、常用目录与会话备注
- **复制粘贴**：`Ctrl+V` / `Ctrl+Shift+V` / 右键粘贴，`Ctrl+Shift+C` 复制选区

### 已知问题

- Electron 45 的安装脚本要求 Node ≥ 22，低版本会退回手动下载运行时（`run.bat` 会自动处理）
- 手机控制面板默认只监听 `127.0.0.1`，手机访问需要 Tailscale 等内网穿透手段
