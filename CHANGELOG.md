# 更新日志

本文件记录 AgentHub 的主要变化。
格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.2.0] - 2026-12-19

**主实现换成 Tauri 2 + Rust**（原 Electron / JavaScript 主进程的实现保留在 `electron` 分支）。

### 变更

- **后端整体换成 Rust**（`subproject/tauri_app/src-tauri/src/`，12 个模块 5100+ 行）：
  store / suppliers / migrate / commands / sessions / history / usage / quota / notify / remote，
  分别用 portable-pty（ConPTY）、calamine（xlsx）、axum（手机联动 HTTP + SSE）、reqwest（HTTPS）实现；
  渲染层（xterm.js + 原生 JS/CSS）原样复用，通过 `renderer/tauri-api.js` 提供与原 `preload.js`
  完全一致的 `window.api`。数据目录不变（`%APPDATA%\AgentHub\`），旧配置直接接着用。
- **窗口无边框化**：`decorations: false`，标题栏右侧自绘最小化 / 最大化 / 关闭按钮，
  拖动与双击最大化走 `window.startDragging()` —— 不再出现系统标题栏那一行，整体更协调。
- **体积从 ~880 MB 降到 7.3 MB**（单文件 exe），常驻内存从 ~500 MB 降到 ~32 MB，进程数从 4 降到 1。
- 构建与脚本改为 Rust：`npm run build / dev / check / e2e`；`run.bat` 没编译过就自动编译再启动。
- 桌面快捷方式 `AgentHub.lnk` 改指 `src-tauri\target\release\agenthub.exe`。
- CI 增加 Windows 上的 `cargo check` 任务。

### 新增

- 端到端自测脚本 `subproject/tauri_app/output/test-e2e.mjs` + `run-e2e.ps1`
  （WebView2 远程调试 + 手机控制台 HTTP/SSE，34 项断言：PTY 往返、`.cmd` 垫片启动、
  会话级 `--settings` 生成、配额 HTTPS、供应商增删等），debug 与 release 均全通过。

### 修复

- 编辑模型供应商后 `state.providers` 未同步，导致「新增会话」弹窗里看不到刚加的模型（需重启才出现）。

## [0.3.0] - 2026-12-20

### 变更

- **iOS 风格化**：弹簧曲线、按压软缩放、标题栏/状态栏毛玻璃、弹窗回弹、
  分组列表圆角容器 + 内缩分隔线、选中项左侧指示条。
- **侧栏会话行重排**：主行 = 会话标题（完整显示）；副行 = 备注优先，没有备注才显示相对路径；
  模型与工具收成**色点**（原来每行都写 `MiniMax-M3.1-Flash` + `claude` 徽章，纯噪声）；
  完整路径 / 模型 / 备注 / 启动时间进 tooltip。
- **会话可自定义命名**：侧栏右键「重命名…」，顶替项目名显示，留空恢复。
- **侧栏宽度可调**：拖中间分隔条（220–560px），双击恢复默认，宽度记在设置里。
- **新会话不再继承目录默认备注**（否则同目录新会话全带着旧备注，分不清谁是谁）。

### 修复

- 手机推送发不出去：hook 缺 Content-Type（415 拒收）、推送阻塞 hook 响应（拖过 curl 超时）、
  会话 id 口径不一致、JSON 响应缺 charset、**reqwest 自动读环境代理**导致 TLS 握手失败。
- 改了前端但 exe 里还是旧 JS（`build.rs` 缺 `rerun-if-changed`）。
- 侧栏全量重建导致滚动位置归零、动画无法播放；复用节点时数据过时。
- 端口被占时整个应用 panic 退出；Rust 锁中毒导致连锁崩。

### 新增

- 启动时自动恢复上次跑着的会话（`--resume` 接回上次的对话）。
- 手机控制台「▶ 继续」按钮 + `POST /api/sessions/:id/resume`。
- 崩溃诊断：panic 写入 `%APPDATA%\AgentHub\agenthub.log` 并弹提示。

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
