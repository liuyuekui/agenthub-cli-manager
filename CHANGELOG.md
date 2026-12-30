# 更新日志

本文件记录 AgentHub 的主要变化。
格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.6.0] - 2026-12-30

前端 UI 质感升级：结构 / 层次 / hero 参考 Antigravity，色彩规则 / 对比 / 空态 / 动效参考 DSH Go。

### 修复

- **白色滚动条**：`:root` 声明 `color-scheme: dark`（原生滚动条 / 下拉 / 复选框 / 日期选择器不再掉回亮色）；
  去掉 `.sidebar-list` 的 `scrollbar-width: thin`（Chromium 121+ 里它会让 `::-webkit-scrollbar-*` 整组失效）。
- `.empty-hint` 补齐样式（之前全仓 0 条 CSS，14 处空状态是裸文字）；侧栏空状态改走 `syncList` 不再重复堆积，并带一个动作按钮（新建会话 / 打开目录 / 重新扫描）。
- 长弹窗（设置 / 定时任务）改 flex 列：头尾固定、表单区自己滚，页脚不再被滚出视野。
- 侧栏置顶区不再被 `syncList` 的排序挤到下面（排序跳过不属于复用表的节点）。
- 会话头拥挤时标题可省略、状态胶囊不再折行。

### 变更

- **设计令牌**：表面 5 级重定（偏蓝灰、拉开层次）、`--hairline` / `--inner-hi`、强调色角色表（`--accent*` / `--accent-glow` / `--on-accent`）、字号 / 间距 / 阴影 / 动效时长 token；弱文字对比度提高（`--fg-2 #8a93a5`、`--fg-3 #5f6879`）；全站数字 `tabular-nums`。
- **强调色预设**：设置里可选 蓝（默认）/ 紫 / 青，点击立即预览、保存后记住。
- **标题栏** 48px 玻璃 + 内高光，主按钮胶囊化，新增「运行中 N / 空闲」状态胶囊（点击回到会话视图）。
- **页签**改为 iOS 分段控件（与侧栏分组语言统一）。
- **侧栏**：分组标题 sticky 毛玻璃；会话行悬停渐变、选中左侧 2px 强调色指示条；运行态圆点带呼吸光晕；置顶区卡片化。
- **主区**：顶部淡强调色径向光晕；统计卡 / 供应商卡 / 上下文卡统一「内高光 + 1px 边 + 阴影」，悬停微抬升。
- **欢迎页** hero 化：光晕 + 快捷键提示（`Ctrl+K` / `Ctrl+N` / `Ctrl+Shift+F`）+ 卡片化最近目录。
- **弹窗**：模糊遮罩、16px 圆角 + 顶部渐变、输入框统一（悬停 / 聚焦 accent 描边 + 3px 光晕）、危险按钮红色渐变。
- **状态栏** 30px chip 化；没选中会话时隐藏「工具 / 目录」两枚 chip。
- e2e 69 → 73 项（深色原生控件 / 弹窗页脚 / 空状态不堆积 / 置顶区顺序 / 强调色预览 / 分段页签 / 状态胶囊）。

## [0.5.0] - 2026-12-30

这一版以「还债 + 补齐日常体验」为主，分三批落地；分屏 / 多窗格留待后续版本。

### 新增

- **自绘弹窗**：原生 `prompt()` / `confirm()` 全部换成应用内弹窗（破坏性操作红色主按钮，Enter 确认 / Esc 取消）。
- **工作区**：会话分组右键可「重命名工作区…」「置顶工作区」（别名与置顶存在 `agenthub.json` 的 `workspaces`）；组标题可点击折叠，折叠状态存 localStorage，折叠组里有未读时亮小蓝点。
- **会话概览**：新增「上下文用量」进度条（来自 transcript 的 usage，按供应商 `contextLimit` 算百分比，≥80% 变黄、≥95% 变红）与「改动的文件」列表（Edit / Write / MultiEdit，点击在资源管理器选中）。
- **子代理**：Claude Code 会话头显示「子代理 N」胶囊（有在跑的会呼吸），点开看谱系，点一条只读查看它的对话。
- **定时任务**：会话右键「定时任务…」，支持每天 HH:MM / 每隔 N 分钟 / 一次性；带授权确认卡；后台每 30 秒扫描，到点会话没在跑会先自动恢复再发提示词。
- **审批提示条**：`PermissionRequest` hook 到达时，终端顶部浮出「Claude 请求使用 …」+「允许 / 拒绝」（向 PTY 发 Enter / Esc），`Stop` 或任意输入后自动消失。
- **会话分叉**（Claude Code）：右键「从此会话分叉」= `--resume <id> --fork-session`，新会话继承历史、原会话不受影响。
- **MCP 列表**：设置里只读列出 Claude（`~/.claude.json`）与 Codex（`~/.codex/config.toml`）已配置的 MCP 服务器，不改用户配置。
- **手机控制台**：按键行（Esc / ^C / Tab / ↑ / ↓ / Enter / 允许 / 拒绝）、`?session=` 深链接直接定位会话、待审批卡片按钮；`/api/sessions/:id/input` 支持 `requestId` 幂等去重；推送链接带会话 id。
- **手机服务诊断**：设置里显示防火墙状态（未放行时一键 UAC 放行 `netsh`）、控制台 URL 二维码（vendor `qrcode-generator`，MIT）；`console_url` 遇到监听 `0.0.0.0` 时自动换成本机局域网 IP。
- **可发现性**：标题栏加命令面板按钮、页签栏加终端搜索按钮、命令面板加「键盘快捷键」速查表。
- **对话 Markdown**：对话面板支持轻量 Markdown（先转义再渲染；围栏代码块带复制按钮、行内代码、粗体 / 斜体、标题、列表、引用、链接只放行 http/https）。
- **新建会话**：模型只保留「供应商 / 模型配置」下拉，列表外的模型选「自定义模型…」才出现手填框。

### 变更 / 修复

- 设置弹窗删掉不生效的旧 provider 三件套（Base URL / API Token / 上下文上限；旧数据原样保留在 `agenthub.json`，只停止读写）。
- 工程目录右键改为菜单（在资源管理器中打开 / 从列表移除，移除带确认）。
- 状态栏「输入法就绪」常态隐藏，只在组字中显示；没选中会话时隐藏页签；组标题不再强制大写。
- `check-syntax.mjs` 跳过 `target/` `gen/`；e2e 测试配置不再继承真实实例的 `windowState`。
- e2e 断言 57 → 69 项。

## [0.4.0] - 2026-12-28

### 新增

- **终端字号可调**：`Ctrl` + 滚轮 / `Ctrl` + `=`/`-`/`0`，或设置里的 `terminalFontSize`
  （以前设置项在，前端却硬编码 13px）。
- **窗口状态记忆**：记住位置 / 大小 / 最大化，下次启动原样恢复。
- **记住上次的视图 / 页签 / 选中会话**。
- **关闭确认**：有会话正在运行时关窗会先弹确认，避免误点一下杀掉全部 CLI 会话。
- **空闲提醒**：手机联动里的 `notifyIdle / idleMinutes` 真正生效（会话静默 N 分钟推一次，有新输出重新计时）。
- **复制 / 导出终端输出**：会话右键菜单、会话「更多」菜单和命令面板都能用。
- **拖文件 / 目录进终端** → 插入完整路径（带空格的自动加引号）。
- **供应商「测试连接」**：用当前 Token + Base URL 请求 `/v1/models`，Key 填错当场提示。
- **手机控制台访问令牌**：首次启动自动生成 `mobile.authToken`，`/api/*` 必须带
  `Authorization: Bearer` 或 `?token=`；去掉 `CorsLayer::permissive()`；hook 的 curl 也带令牌；
  通知里的控制台链接自动附 `?token=`。设置里可查看 / 修改令牌。
- 全局快捷键改走捕获阶段（修复终端聚焦时 `Ctrl+N` 同时给 CLI 发 `^N`），新增
  `Ctrl+1..6` 切视图、`Ctrl+Tab` 切会话；命令面板标注快捷键。
- 给 WebView 加了本地 CSP（`tauri.conf.json`）。

### 变更 / 性能

- **PTY 输出聚合**：每 16ms 合并发一条 `session:event`（以前每 8KB 一块就 emit），
  前端再按 `requestAnimationFrame` 批量 `term.write`；`s.output` 上限 256KB / 落盘 64KB。
- **`sessions.json` 静置落盘**：输出停 2 秒才写盘（以前只要在输出就每 2 秒整份重写）。
- **`sessions_history` 改 async + 线程池**（整份 transcript 解析不再卡主线程）；
  **`usage_scan` 放阻塞线程池**。
- **`chatCache` 不再每次切会话就清空**：没新输出的会话切来切去不重复读盘；
  有新输出（`data` 事件）才作废对应缓存。
- **未读标记不再只在「会话」视图生效**：在看用量 / 供应商页时后台会话出输出也会记未读。
- 启动 `init()` 并行拉数据；开屏动画只在首次启动完整播放（之后 260ms 闪现）。
- `notifyIdle / idleMinutes`、`terminalFontSize` 两个「死设置」均已接通。

### 修复

- 手机控制台脚本兼容需要令牌的接口（`apiFetch`，401 时提示重新输入令牌）。
- 手机接口不再下发 `Access-Control-Allow-Origin`，防本机任意网页调用。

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
