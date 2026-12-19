# AgentHub

[![Electron](https://img.shields.io/badge/Electron-45-47848F?style=flat-square&logo=electron)](https://www.electronjs.org/)
[![Tauri](https://img.shields.io/badge/Tauri-2-24C8DB?style=flat-square&logo=tauri)](https://tauri.app/)
[![Rust](https://img.shields.io/badge/Rust-backend-DEA584?style=flat-square&logo=rust)](https://www.rust-lang.org/)
[![xterm.js](https://img.shields.io/badge/xterm.js-5.5-000000?style=flat-square)](https://xtermjs.org/)
[![Node](https://img.shields.io/badge/node-%3E%3D18-5FA04E?style=flat-square&logo=node.js)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-MIT-yellow.svg)](LICENSE)
[![Windows](https://img.shields.io/badge/platform-Windows-0078D4?style=flat-square&logo=windows)](https://learn.microsoft.com/windows)

**多会话 AI CLI 管理器** —— 把多个 **Claude Code / Codex** 会话并行跑在一个窗口里。

独立伪终端、活动时间线（甘特图）、对话回溯、每会话备注、多家 API 供应商、
用量与套餐余量、iPhone 联动推送与远程指挥。
**中文输入法开箱即用** —— 组字（拼音）就地显示，不重蹈原版 cmd manager
「不显示拼音、退格误删汉字」的覆辙。

| 终端会话 | 活动时间线 | 模型供应商 | 手机控制台 |
|:---:|:---:|:---:|:---:|
| ![终端](subproject/electron_app/output/screenshots/01-终端会话.png) | ![时间线](subproject/electron_app/output/screenshots/05-活动时间线.png) | ![供应商](subproject/electron_app/output/screenshots/09-模型供应商.png) | ![手机](subproject/electron_app/output/screenshots/19-手机控制台.png) |

---

## 快速开始

```bash
git clone https://github.com/liuyuekui/agenthub.git
cd agenthub
npm run setup      # 安装依赖（应用本体在 subproject/electron_app）
npm start
```

Windows 也可以直接双击根目录的 `run.bat`（首次会自动装依赖，
Electron 运行时拉不下来时会自动从镜像站下载）。

> **Node 版本**：应用本身 Node 18+ 就能跑；但 Electron 45 的安装脚本要求 Node ≥ 22，
> 版本太低时 `npm install` 会拉不到运行时 —— `run.bat` 会走「手动下载」这条路。
> 真要手动装的话：把 `electron-v45.6.1-win32-x64.zip` 解压到
> `subproject/electron_app/node_modules/electron/dist/`，
> 再把 `node_modules/electron/path.txt` 写成 `electron.exe`（**末尾不要留换行**）。

### 另一套实现：Tauri 2 + Rust 后端

`subproject/tauri_app` 是同一套界面的 **Tauri 2** 实现：Electron 主进程逻辑（`src/*.js`）全部用 Rust 重写
（`subproject/tauri_app/src-tauri/src/*.rs`），渲染层（xterm.js + 原生 HTML/CSS/JS）原样复用，
只把 `preload.js` 换成 `renderer/tauri-api.js`（Tauri invoke 桥，接口完全一致）。
两套实现共用同一个 `%APPDATA%\AgentHub\` 数据目录（`agenthub.json` / `sessions.json`）。

```powershell
cargo build --release --manifest-path subproject/tauri_app/src-tauri/Cargo.toml
# 产物：subproject/tauri_app/src-tauri/target/release/agenthub.exe
```

详细架构、Electron ↔ Tauri 模块对应表与自测脚本见 [subproject/tauri_app/README.md](subproject/tauri_app/README.md)。

### 固定到任务栏，点图标直接启动

桌面上会自动生成 `AgentHub.lnk`（指向 `node_modules\electron\dist\electron.exe` + 应用目录，
图标是应用自己的闭环标记）。**把它拖到任务栏固定，之后点图标就能直接启动**：

- 启动时不闪黑框（直接跑 electron.exe，不经过 npm）
- 应用没开时 → 正常启动
- 应用已经开着 → **只把窗口叫到前台**（单实例锁，不会开第二个）

图标由 `subproject/electron_app/output/make-icon.py` 生成（闭环控制框图），
产物在 `subproject/electron_app/build/icon.ico`；打包时 electron-builder 会自动用它。
快捷方式丢了可以重新生成：

```powershell
powershell -ExecutionPolicy Bypass -File subproject\electron_app\output\make-shortcut.ps1
```

---

## 能做什么

| 功能 | 说明 |
|---|---|
| 多会话并行 | 每个会话一个独立 ConPTY 伪终端，跑 `claude` / `codex` / `cmd` |
| 内嵌终端 | xterm.js 渲染，ANSI 颜色、字号、滚屏都正常；**组字（拼音）就地显示** |
| 独立窗口 | 一键用 Windows Terminal 另开一个真正的终端窗口 |
| 活动时间线 | 甘特图看所有会话什么时候在跑、跑了多久 |
| 对话历史 | 直接读 CLI 自己的 transcript（`~/.claude/projects/**.jsonl`、`~/.codex/sessions/**.jsonl`） |
| 备注 | 每个会话写点东西，自动保存 |
| 供应商切换 | 自定义 Base URL / Token / 模型，注入 `ANTHROPIC_*` 环境变量 |
| 续接会话 | 新建会话时填上会话 ID，用 `--resume` 接回之前的对话 |
| 点开旧会话直接续跑 | 退出 App 再打开，点侧栏里的旧会话 = **原地恢复**：会话 ID 不变、历史输出留着、CLI 用 `--resume` 接回上次的对话（不是另开一个新会话） |
| **cmd manager 迁移** | 设置里一键导入原版的模型配置、会话模板、常用目录和会话备注 |
| **一键启动（固定图标）** | 侧栏顶部固定常用组合，点图标直接起会话；会话/工程行悬停也有一排工具图标直接起 |
| **多家 API 供应商** | 独立页管理任意多家供应商：token、控制台、多个模型、每家给 Claude/Codex 配不同端点、评分备注，**可新增/编辑/删除** |
| **会话内切换模型** | 会话标题栏下拉直接换模型（同供应商走 `/model`，换供应商自动重启并**继承原会话**） |
| **删除会话** | 会话右键 / 更多菜单里删除；备注不会丢 |
| **API Token 用量** | 统计近 30 天每个模型的输入/输出/缓存读与请求数，按模型和按天看 |
| **供应商独立生效** | 每家 API 用自己的端点/token/模型（Claude Code 走 `--settings`，能盖过全局配置） |
| **手机联动** | 任务完成 / 需要你确认时推送到 iPhone，手机上直接看输出、答问题、下一步指令（[方案说明](docs/mobile.md)） |
| **推送逐会话可选** | 默认**每个会话都不推送**（会话列表左侧的铃铛，每个会话可以单独开关、单独设粒度）。任何会话重启、打开都不会丢设置 |
| **套餐余量** | 直接查供应商的 coding_plan/token_plan 接口：5 小时滚动窗口 + 周窗口的剩余百分比、计数与重置倒计时 |
| **终端尺寸正确** | 按终端实际列/行启动 CLI，不再出现「排版错位 + 输入法跑到最右侧」 |
| **甘特图** | 条带按当时用的模型上色、切过模型分段显示、附图例；**时间尺度可切换**（自动 / 30 分钟 ~ 7 天） |
| 控制主题图标 | 闭环框图、机器人、阶跃响应、积分环节……图标全是控制系统符号 |

## 多家 API 供应商

左侧活动栏第二个图标（数据源）→ 供应商页。可以：

- **新增 / 编辑任意多家**：名称、控制台地址、API Token、评分、备注
- 每家配**多个模型**（带颜色，颜色会同步到甘特图和用量图）
- 每家给 **Claude Code / Codex 分别配端点**（例如 minimax 的 Claude 端点是
  `https://api.minimaxi.com/anthropic`，Codex 端点是 `https://api.minimax.cn/v1`），
  还支持附加参数（`--effort max`、`-c model_reasoning_effort="high"`）
- Codex 的端点通过 `-c model_providers.<id>...` 注入，**不动你自己的 `~/.codex/config.toml`**

## 会话内切换模型

会话标题栏的下拉框列出「供应商 × 模型」：

- **同一供应商换模型** → 往终端发 `/model <名>`，当前对话不中断
- **换到另一家供应商** → 环境变量在进程启动时就定死了，只能原地重启；
  Claude 会话启动时用 `--session-id <uuid>` 固定了 ID，重启时 `--resume` 接回**同一条对话**。
  （会话**还没有上文**时不会用 `--resume`——那样 Claude Code 会报
  `No conversation found`，改成沿用同一个 ID 从零开始，不报错。）

## 终端粘贴与会话恢复

- **粘贴**：`Ctrl+V`（或 `Ctrl+Shift+V`、鼠标右键）都直接进终端 —— xterm 默认会把 Ctrl+V 当 `^V` 发给 CLI，现在由应用接管，走 Electron 剪贴板；大段粘贴会提示「已粘贴 N 个字符（N 行）」。
  Claude Code 自己会把多行粘贴折叠成 `[Pasted text #1 +N lines]`，这是它的设计，内容其实是粘上了。
- **退出后再打开**：上次开过的会话（含最近的终端输出、备注、完整对话记录）会从
  `%APPDATA%\AgentHub\sessions.json` 恢复成「已退出」状态，**不会**自动起进程；
  「对话」页能读到该会话完整的对话记录。
- **点开就接着跑**：直接点侧栏里的旧会话，会**原地恢复** —— 会话 ID 不变（备注、对话记录、
  列表位置都还在）、历史输出留着，CLI 用 `--resume` 接回上次的对话继续干，
  **不是另开一个新会话/新窗口**。正在运行的会话点一下只是切过去，不会起第二个进程。
  会话头部的按钮在已退出时显示「继续」，做的也是同一件事。

## 一键启动：点固定图标就能起

侧边栏最上面是**固定区**，一排图标，每个图标是一个「目录 + 工具 + 供应商 + 模型」的组合：

- **怎么固定**：会话的「⋯」菜单里选「固定这个组合（点图标直接启动）」；
  或者在代码里/设置里预置
- **怎么用**：点图标 → 立刻用这套配置起一个会话，自动切到「会话」页并选中它
- **怎么取消**：右键固定图标 → 移除
- 图标配色跟工具走：Claude 橙、Codex 蓝、命令窗口灰

另外，**会话行和工程目录行悬停时**也会浮出一排小图标（Claude / Codex / 命令窗口），
点一下就按该目录 + 当前默认供应商直接起，不用开弹窗填表。

## 备注

备注显示在左侧会话列表里（名称下面一行），同一目录下开了多个会话时靠它区分。

- 每个会话有**自己的备注**，互不覆盖
- 新会话会继承该目录上次的默认备注（从 cmd manager 导入的备注就是以目录默认值保存的）

## API Token 用量 + 套餐余量

左侧活动栏仪表图标 → 用量页。进页面自动统计一次。

**用量统计**（读 CLI 自己的会话记录，不额外采集）：

| 来源 | 位置 |
|---|---|
| Claude Code | `~/.claude/projects/**/*.jsonl` 里 `message.usage` |
| Codex | `~/.codex/sessions/**/rollout-*.jsonl` 里 `token_count` |

按模型（输入 / 输出 / 缓存读 / 请求数）和按天汇总，模型颜色与供应商配置一致。

**套餐余量**（移植自桌面的 `minimax_token_info.py`）：按供应商查
`/v1/coding_plan/remains`，显示每个模型分组的

- 5 小时滚动窗口：剩余百分比（进度条，≤20% 红 / ≤45% 黄 / 其余绿）、窗口起止、剩余次数/总量、重置倒计时
- 周窗口：同上

token 用量页右上角可以切换供应商、点「刷新」重新查询。

## 从 cmd manager 迁移数据

设置 →「从 cmd manager 导入…」，扫描桌面上的 `cmd\` 目录：

- **模型供应商**：`llm_supplier.xlsx` 里的 10 家（token / 控制台 / 模型 / 端点 / 评分 / 备注）
- **会话模板**：目录 + 工具 + 模型 + effort，「新建会话」里一键复现
- **常用目录**：进工程列表
- **会话备注**：`session_setting.toml` 按 Claude 会话 ID 存的，先反查工作目录再挂到目录上
  （所以改个目录名、重开会话都还看得见）

导入结果存在 `%APPDATA%\AgentHub\agenthub.json`。

---

## 目录结构

```
agenthub/
├─ .github/                   GitHub 模板：CI、Issue 表单、PR 模板
├─ docs/
│  ├─ design.md               设计说明（架构、每个坑是怎么填的）
│  └─ mobile.md               iPhone 联动方案
├─ subproject/
│  ├─ electron_app/           ← Electron 版（JavaScript 主进程 + 原生前端）
│  │  ├─ main.js              主进程：窗口、IPC、事件转发
│  │  ├─ preload.js           受限 API（contextBridge）
│  │  ├─ src/                 会话管理 / 命令拼装 / 对话历史 / 持久化（CommonJS）
│  │  ├─ renderer/            界面（原生 ES Module + 手写 CSS）
│  │  ├─ build/               应用图标
│  │  ├─ input/               配置与素材（默认值、快捷键说明）
│  │  └─ output/              构建脚本、测试脚本、截图、打包产物
│  └─ tauri_app/              ← Tauri 2 版（Rust 后端，界面复用）
│     ├─ renderer/            前端（复用 Electron 版 + tauri-api.js 桥 + xterm.js）
│     ├─ src-tauri/           Rust 后端（main/store/sessions/commands/remote/…）
│     ├─ input/               说明
│     └─ output/              端到端自测脚本 run-e2e.ps1 / test-e2e.mjs
├─ package.json               根目录快捷脚本（setup / start / dist / check / tauri:*）
├─ run.bat                    Windows 一键启动
├─ config.yaml                项目元信息
├─ CHANGELOG.md
├─ CONTRIBUTING.md
└─ LICENSE
```

`docs/index.html`、`src/index.html` 这类目录索引页是本地工作区浏览器自动生成的，
不入库（见 `.gitignore`）。

---

## 开发

```bash
npm run check     # 语法检查（Electron 版 + Tauri 版渲染层）
npm run dist      # 打包（electron-builder → subproject/electron_app/output/dist）

# Tauri（Rust 后端）版
cargo check --manifest-path subproject/tauri_app/src-tauri/Cargo.toml
cargo build --release --manifest-path subproject/tauri_app/src-tauri/Cargo.toml
powershell -ExecutionPolicy Bypass -File subproject\tauri_app\output\run-e2e.ps1   # 端到端自测
```

主进程是 CommonJS，渲染进程是 ES Module —— 别混着写。
更细的约定见 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 快捷键

`Ctrl+N` 新建会话 · `Ctrl+,` 设置 · `Esc` 关闭弹窗。
终端内的按键全部透传给 CLI。

---

## 与 cmd manager 的关系

`cmd manager`（`Desktop\cmd\CMD.exe`）是 Rust + egui 写的闭源程序，源码在作者机器上，改不了。
本项目是**独立重写**，功能对标但实现不同；顺便修掉了它的输入法问题
（组字串没被正确渲染，退格时把已经拼好的汉字一起删掉）。

---

## 许可

[MIT](LICENSE) © 2026 liuyuekui
