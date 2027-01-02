# AgentHub · 设计说明

> 参考对象：桌面上的 `cmd manager`（Rust + egui 写的多会话 CLI 管理器）与 Antigravity（Electron/VS Code 系的 IDE 外壳）。
> 目标：把 cmd manager 缺的**界面质感**和**中文输入法**补上，同时不丢掉它的核心能力。

---

## 1. 为什么重写而不是改 cmd manager

cmd manager 的源码在作者（lvjinya2026）机器上，本机只有编译好的 `CMD.exe` / `cmd_manager.dll`，改不动。
不过诊断它的输入法问题时拿到了一条很有价值的结论：

| 现象 | 根因 |
|---|---|
| 输入框不显示拼音 | winit 在 Windows 上默认 `ime_allowed = false`，窗口不挂 IMM32 上下文，`WM_IME_COMPOSITION` 永远送不到上层 |
| 退格删掉已提交的汉字 | 组字期间退格被当成普通按键处理 |

**所以新架构从一开始就把输入法设计对了**：
终端用 **xterm.js**（浏览器 DOM 渲染），它内部有 CompositionHelper —— 组字串就地渲染在终端里，
提交时才把成品文字交给 `onData`。这是浏览器原生能力，不需要碰任何 Win32 IME API，也就不会重蹈覆辙。

状态栏还实时显示「输入法组字中 / 输入法就绪」，一眼能看出输入法状态。

---

## 2. 技术选型

| 层 | 选择 | 理由 |
|---|---|---|
| 外壳 | Tauri 2（WebView2） | 不带 Chromium：单文件 ~7 MB、常驻内存 ~32 MB、只 1 个进程；界面仍是标准 Web 技术 |
| 后端 | Rust（tokio / portable-pty / calamine / axum / reqwest） | 并发与稳定性更好；没有 Node 运行时与原生模块 ABI 问题 |
| 终端 | xterm.js 5.5 + portable-pty 0.9（ConPTY） | VS Code 同款终端渲染；PTY 直接编进二进制，分发干净 |
| 前端 | 原生 ES Module + 手写 CSS | 不需要构建链，`npm run dev` 直接跑；改一行刷新就见效 |
| 持久化 | 用户数据目录下的 `agenthub.json` | 设置 / 备注 / 常用目录（与原 Electron 版同一份文件） |

> 原实现是 Electron 45 + JavaScript 主进程，保留在 `electron` 分支；
> 界面、配置格式、行为完全一致，可随时切回对比。

### 2.1 npm 全局 CLI 的启动坑

`claude`、`codex` 在 Windows 上是 **npm 垫片**：

```
C:\Users\<user>\AppData\Roaming\npm\claude        ← 无扩展名的 shell 脚本，Windows 跑不了
C:\Users\<user>\AppData\Roaming\npm\claude.cmd    ← 真正能跑的
```

`CreateProcess` 不能直接执行 `.cmd`（error 2），无扩展名那个又是非法 PE（error 193）。
解决办法（`src-tauri/src/commands.rs`）：

1. `where <bin>` 拿到全部候选，**只挑 `.exe/.com/.cmd/.bat`**；
2. 如果落在 `.cmd` 垫片上，就写一个一次性的 `launch-<hash>.cmd` 包装脚本
   （内容完全由我们控制），再由 `cmd.exe /d /c <脚本>` 拉起。

> 为什么多这一步：portable-pty 会把每个参数按 CRT 规则重新加引号，
> 直接传 `.cmd` 垫片的路径 + 参数会被 cmd.exe 二次解析搞坏。
> 用包装脚本把整条命令行固定下来，就绕开了 cmd 那套「引号计数」的恶心解析规则。

---

## 3. 界面结构

```
┌───────────────────────────────────────────────────────────────┐
│ ◈ AgentHub   多会话 AI CLI 管理器      [＋新建会话][目录][⚙]  │ 40px 自绘标题栏
├────┬──────────────┬──────────────────────────────────────────┤
│ ▤  │ 会话         │  Desktop  C:\Users\...\Desktop   ●运行中  │
│ ▣  │  ▸ 目录分组  │  [独立窗口][打开目录][结束][⋯]            │
│ ◷  │  ▸ 会话卡片  ├──────────────────────────────────────────┤
│    │              │  终端 │ 概览 │ 对话 │ 备注                │
│ ⓘ  │              │  ┌────────────────────────────────────┐  │
│    │              │  │  xterm.js 终端（内嵌 ConPTY）       │  │
├────┴──────────────┴──────────────────────────────────────────┤
│ ● 1 运行 / 1 个会话   claude  ·  C:\...   输入法就绪   10:58  │ 26px 状态栏
└───────────────────────────────────────────────────────────────┘
```

* **活动栏**（左）：会话 / 工程目录 / 时间线 / 关于，图标是内联 SVG（不是 unicode 字形，渲染稳定）。
* **侧边栏**：会话按工作目录分组，工程目录按最近使用排序。
* **主区**：终端 / 概览 / 对话 / 备注 四个页签。
* **状态栏**：运行数、工具与模型、当前目录、输入法状态、时钟。

配色走 VS Code / Antigravity 那一套：低饱和三层底色 + 单一强调蓝 + 1px 细边框 + 6~12px 圆角。

### 3.1 侧栏会话行（重排过一次）

最初的写法是三行：**项目名 / 完整路径 / 备注**。实际用起来有两个硬伤：

1. 项目名是「目录 basename」—— 同一个目录下开 6 个会话，全都叫 `Desktop`，先天就重复；
2. 路径行又和项目名重复，而且 CSS 的 `text-overflow` 从**尾部**截断，
   把最关键的那段（`C:/Users/Administrator/Des…`）砍掉了，反倒看不出这是哪个目录。

参考 Antigravity / VS Code / Warp 的做法重排后：

```
DESKTOP                                    6      ← 组标题：项目名（小节标题样式）
┌────────────────────────────────────────────────┐
│ ● Desktop                          ●    ●       │  ← 主行：名字 + 模型色点 + 工具色点
│   Google                                        │  ← 副行：备注（暖色，最有辨识度）
├────────────────────────────────────────────────┤
│ ● Desktop                          ●    ●       │
│   isee                                          │
└────────────────────────────────────────────────┘
```

| 位置 | 内容 | 理由 |
|---|---|---|
| 主行 | 会话标题（自定义名优先，否则项目名） | 唯一标识，完整显示不截断 |
| 副行 | 备注优先；没有备注才显示相对路径 | 备注是用户自己写的，辨识度最高 |
| 模型 | **一个色点**（供应商里配的模型色） | 每行都写 `MiniMax-M3.1-Flash` 是纯噪声；色点既区分了模型又和备注的暖色不冲突 |
| 工具 | **一个色点**（claude 橙 / codex 蓝 / cmd 灰） | 同上，重复的文字徽章只占地方 |
| tooltip | 完整路径 / 模型 / 备注 / 启动时间 | VS Code / JetBrains 的做法：路径进 tooltip，不占行内空间 |
| 组标题 | 项目名（不是路径）+ 会话数 | 路径太长，一行放不下 |

> **同名会话怎么区分**：① 备注（每个会话可写）② **自定义命名**（侧栏右键「重命名…」，
> 顶替项目名显示，留空恢复）③ 相对路径。
> 曾经用「启动时间戳」区分，但一行里挤不下时间+模型+工具，反而更乱，去掉了。

### 3.2 iOS 风格层

视觉参考 iOS / iPadOS，不是照抄控件，是取它的**运动语言**：

| 手法 | 实现 |
|---|---|
| 弹簧曲线 | `--ease-ios: cubic-bezier(.32,.72,0,1)`（起步快、尾巴长，收得干净） |
| 按压软缩放 | 按钮 / 列表行按下 `scale(.965)` |
| 毛玻璃 | 标题栏 + 状态栏 `backdrop-filter: blur(20px) saturate(180%)` |
| 弹窗回弹 | 从 `.92` 弹到 `1.012` 再回落 `1` |
| 分组列表 | 同目录会话装进**圆角容器**，行间是**内缩的分隔线**，选中项左侧蓝色指示条 |
| 小节标题 | 组标题用 uppercase + 大字距 + 细体的灰 |

### 3.3 侧栏宽度可调

拖中间那条分隔条改宽度（220–560px），双击恢复默认 320px。
宽度存进设置（`settings.sidebarWidth`），下次打开还在。

---

## 4. 从 cmd manager 迁移数据

原版 cmd manager 的配置在桌面上的 `cmd\` 目录里，AgentHub 提供一键导入
（设置 →「从 cmd manager 导入…」）。导入逻辑在 `src/migrate.js`。

| cmd manager 的文件 | 里面有什么 | 导入到 AgentHub 的哪里 |
|---|---|---|
| `llm_supplier.xlsx` · `模型供应商` | 名称 / 控制台 / token / 是否启用 / 充值 / 到账 / 评分 / 备注 + 两个多值列（模型公司配置、模型配置） | **供应商（多家 API）** |
| `llm_supplier.xlsx` · `智能体参数` | 每个 CLI 的启动命令与思考深度选项 | 记录（agents） |
| `llm_supplier.xlsx` · `定时脚本` | 脚本路径 + cron | 记录（schedules，暂未执行） |
| `lrjey_data/cmd_manager.json` | 常用目录、终端字号、快捷键 | 工程目录列表、终端字号 |
| `lrjey_data/cmd_manager_current.json` | 每个会话的目录 / 工具 / 模型 / effort / provider 环境变量 | **会话模板** |
| `lrjey_data/cmd_manager_llm/window_N.json` | 每个窗口用的模型配置 | 供应商（合并进 xlsx 里同 token 的那家） |
| `session_setting.toml` | 会话备注（按 Claude 会话 ID 存） | 按工作目录存的备注 |
| `lrjey_data/cmd_manager/prompt_history.csv` | 历史提问 | 统计条数（187 条），留作参考 |

### 4.1 供应商数据模型

```js
{
  id: 'minimax',            // 内部 id（可含中文）
  codexId: 'minimax',       // ASCII 短标识，注入 codex 的 model_provider 用
  name: 'minimax',
  console: 'https://platform.minimaxi.com/console/plan',
  token: 'sk-…',
  enabled: true,
  score: 2, note: '充值太多，性能差，模型不更新！',
  models: [{ name: 'MiniMax-M3.1-Flash', enabled: true, topup: 0.1, credit: 1, color: '#ec7c79' }],
  companyConfigs: [
    { tool: 'claude-code', baseUrl: 'https://api.minimaxi.com/anthropic', model: '', args: '--effort max' },
    { tool: 'codex',       baseUrl: 'https://api.minimax.cn/v1',        model: '', args: '-c model_reasoning_effort="high"' },
  ],
}
```

同一个 token 出现多条时自动合并（`store.dedupeSuppliers`），模型颜色以非空为准。

### 4.2 会话内切换模型

| 情况 | 做法 | 原因 |
|---|---|---|
| 同一供应商换模型 | 往 pty 写 `/model <名>` | 不打断当前对话，CLI 自己换 |
| 换供应商 | 原地重启 pty，带 `--resume <会话ID>` | 环境变量在进程启动时固定，改不了；重启后续上对话 |

每次切换记一条 `modelSwitchLog = { from, model, at, restarted, resumed }`，甘特图按这个分段着色。

**怎么保证「继承之前的会话」**：Claude 会话启动时会生成一个 UUID 并用
`--session-id <uuid>` 固定下来（`cliSessionId`）。换供应商重启时改用
`--resume <同一个 uuid>`，所以上下文不丢。之前的实现要等 CLI 回写 ID，
在还没写盘时就重启会接不回对话。

**没有上文时不能 `--resume`**：Claude Code 遇到空会话会直接报
`No conversation found with session ID: <uuid>`（终端一片红字，CLI 退出）。
所以重启前先用 `history.hasConversation(cliSessionId, cwd)` 查一下 transcript
（`~/.claude/projects/**/*.jsonl` 里有没有 user/assistant 正文）：

| 有没有上文 | 怎么重启 |
|---|---|
| 有 | `--resume <同一个 uuid>` → 上下文接着走 |
| 没有 | 不带 `--resume`，仍然用 `--session-id <同一个 uuid>` 从零开始 → 不报错，还是同一个会话文件 |

同供应商换模型走 `/model <名>`，与有没有上文无关，不会报错。
界面上会提示：「这个会话还没有上文，已重新启动」。

### 4.2.1 删除会话

`SessionManager.remove(id)`：结束 pty、从内存列表移除、广播 `removed` 事件，
渲染进程销毁对应 xterm 实例并切到下一个会话。备注存在 `agenthub.json` 里，删会话不会删备注。

**坑：杀掉进程后旧 pty 的 exit 回调会把会话写回列表。**
`pty.kill()` 会触发 `onExit`，它再发一条 `exit`/`update` 事件，
渲染进程收到后 `upsertSession()` 又把会话加回去 —— 表现就是「删了还在」。

解决：给每个会话一个**代次号** `gen`，换进程 / 删除时 `gen++`，
所有 pty 回调先判断 `session.gen !== gen` 就直接返回（旧回调彻底失效）。
渲染进程再加一层 `removedIds` 兜底，已删除的会话不会被复活。

### 4.2.2 换模型后「起不来」

同一个根因：换供应商要重启进程，旧 pty 退出时的 `exit` 事件把会话状态改成了 `exited`，
界面看起来就是「换完模型起不来了」。代次号修好后，换供应商后终端会自动重开：

```
切换前终端含 M3.1-Flash: true
PASS 换供应商后终端自动重开   deepseek-v4-flash · API Usage Billing
PASS 状态仍是运行中           running
PASS 模型/供应商已更新        deepseek/deepseek-v4-flash
```

### 4.2.2 备注的作用域

| 位置 | 键 | 作用 |
|---|---|---|
| 会话自己的备注 | 会话 id | 同一目录多个会话互不覆盖 |
| 目录默认备注 | `cwd:<规范化路径>` | 新会话启动时快照一份，来源是导入的 cmd manager 备注 |

`setNote(id, ...)` 有 id 时只写会话自己那份；只有拿不到 id 时才写目录默认值。
这样「改 A 的备注」不会影响同目录的 B，但新开的会话仍然能继承目录默认备注。

### 4.3 Token 用量

`src/usage.js` 扫描 transcript：Claude 取 `message.usage`，Codex 取 `token_count`，
按模型 / 按天汇总。`<synthetic>` 之类的内部占位会过滤掉。
账本存在 `agenthub.json` 的 `usage` 字段，扫描是幂等的（读文件尾部，不重复累加历史）。

### 4.4 甘特图时间尺度

顶部一排按钮：自动 / 30 分钟 / 1 小时 / 3 小时 / 6 小时 / 12 小时 / 1 天 / 3 天 / 7 天。
选了固定窗口后：起点 = `now - 窗口`，早于起点的会话条带会被裁掉（不是消失），
只显示窗口内的活动；没有活动的会话不会出现在列表里。
「自动」按所有会话的实际时间范围铺满。

### 4.4.2 供应商配置必须走 `--settings`（踩过的大坑）

Claude Code 会把 `~/.claude/settings.json` 里的 `env` 合并进环境变量，而它的优先级
**高于进程环境变量**。也就是说用 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` /
`ANTHROPIC_MODEL` 环境变量注入的供应商配置，会被全局配置整个盖掉 —— 表现就是
「换了供应商，请求还是打到原来那家，于是报 `unknown model 'xxx'`」。

原版 cmd manager 也是用 `--settings`（`--settings ...\cmd_manager_llm\window_N.json`），
AgentHub 照同样的办法做：把会话要注入的 env 写成一个临时文件，再用 CLI 参数传进去
（CLI 参数优先级最高）。

```
%TEMP%genthub-settings\claude-<hash>.json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://api.deepseek.com/anthropic",
    "ANTHROPIC_AUTH_TOKEN": "…",
    "ANTHROPIC_MODEL": "deepseek-v4-flash",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "…", …
  }
}
```

启动命令变成：
```
cmd.exe /d /c ""…
pm\claude.cmd" --session-id <uuid> --settings <上面那个文件>   --dangerously-skip-permissions --model deepseek-v4-flash --effort high"
```

**另一个坑**：`--session-id <uuid>` 指向一个**已经存在**的 transcript 时，Claude Code 直接拒绝启动
（`Error: Session ID … is already in use.`）。所以：

| 情况 | 重启时怎么带 id |
|---|---|
| 有上文（transcript 里有对话） | `--resume <同一个 uuid>` → 上下文接着走 |
| 没上文、transcript 也不存在 | `--session-id <同一个 uuid>` → 从零开始，不报错 |
| 没上文、但 transcript 已存在 | **换一个全新 uuid** → 否则撞 "already in use" |

### 4.5 输入法（IME）

- 终端：xterm.js 原生处理组字，拼音就地显示（见第 1 节）
- **弹窗**：组字期间按回车（选候选词）不会触发「确认」，靠 `e.isComposing || keyCode === 229` 拦截
- **全局快捷键**（`Ctrl+N` / `Ctrl+,`）同样在组字期间禁用
- 状态栏实时显示「输入法组字中 / 就绪」

#### 候选窗跑到最右侧：两个原因

**（1）PTY 尺寸不对。** 之前 PTY 固定用 100×30 启动，而终端实际是 153×44，
CLI 按错宽度排版，光标停在状态行末尾（整行满宽 → 屏幕最右侧）。
现在渲染进程用一个隐藏的「尺子终端」（`TerminalManager._makeRuler`）量出终端区域能放多少列/行，
启动会话时带上这个尺寸，CLI 一次就排版正确。

**（2）光标没被放回输入框。** TUI 只有在收到「焦点变化」时才会把光标放回输入框；
而 xterm 只在焦点真正变化时才给 pty 发焦点序列（`[?1004h` + `[I`），
CLI 首帧渲染又会把光标甩回状态行末尾 —— 于是输入法候选窗就跟着跑到最右边。

处理办法：

| 时机 | 做法 |
|---|---|
| 启动 / 切换会话 | 自动 `term.focus()`，并在 1.2 / 2.6 / 4.2 秒各补一次「重新聚焦」 |
| 终端输出后 | 400ms 后检查光标列号：只有落在终端宽度 55% 之后（说明被甩到最右）才重新聚焦 |
| 重新聚焦 | `textarea.blur()` + `textarea.focus()`，强制 xterm 再发一次焦点序列 |

注意：光标不在最右侧时**不动它**，否则用户正常打字会被打断；
用户正在组字（`ime === 'composing'`）时也不动。

> 单纯往 pty 再写一次 `[I` 没用 —— CLI 没开焦点上报模式时会直接忽略，
> 必须让 xterm 重新发一次（blur + focus）。

### 4.5.1 codex 启动失败

codex 会报
`the argument '--dangerously-bypass-approvals-and-sandbox' cannot be used with '--ask-for-approval'`：
原来同时传了 `--dangerously-bypass-approvals-and-sandbox` 和 `-a never`，两者互斥。
现在只传 `-a never -s danger-full-access --dangerously-bypass-hook-trust`
（和「智能体参数」表里配的一致），并且**直接采用表里的启动命令**。

另外发现：PTY 起来后 CLI 首帧来得很快，而渲染进程的终端实例可能还没建好，
那批输出会被丢掉（终端一片空白）。现在 `TerminalManager` 会先缓存输出，
终端建好时补写回去。

几个实现细节：

* **备注要先还原成目录**。`session_setting.toml` 里的键是 Claude Code 的会话 ID，
  通过 `~/.claude/projects/*/<id>.jsonl` 里记录的 `cwd` 字段反查工作目录，
  再挂到同目录的模板上（`wsl2` → Kyushu_isee、`agenthub` → Desktop、`整体架构` → myprojects）。
* **去重**：模型配置按 `baseUrl + 模型` 去重，模板按 `目录 + 工具` 去重，导入不会产生重复项。
* 供应商配置导入后会**自动成为当前默认**，新建会话时还会带上 `ANTHROPIC_BASE_URL` /
  `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_MODEL` / `CLAUDE_CODE_MAX_CONTEXT_TOKENS`。
  启动日志里会打一份（token 打码）方便核对：
  ```
  [agenthub] session Desktop (claude) env: {"ANTHROPIC_BASE_URL":"https://api.minimaxi.com/anthropic", ...}
  ```

### 4.6 一键启动（固定图标）

数据：`settings.pinnedLaunches = [{ id, name, cwd, tool, supplierId, model, effort }]`

| 入口 | 行为 |
|---|---|
| 侧栏固定区 | 点图标 → `sessions.start({cwd, tool, supplierId, model})`，立刻启动并选中 |
| 会话行 / 工程行（悬停） | 浮出三个工具图标（Claude / Codex / 命令窗口），点一下按该目录 + 当前默认供应商起 |
| 会话「⋯」菜单 | 「固定这个组合」把当前配置加进固定区（同名同配置不重复加） |
| 固定图标右键 | 移除该固定项 |

固定区在所有视图下都显示在侧栏顶部；图标配色跟工具一致（Claude 橙 / Codex 蓝 / cmd 灰）。
模型标签和启动图标占同一个位置：平时显示模型，悬停时淡出模型、浮出启动图标，宽度不会跳。

### 4.7 任务栏图标与快捷方式

| 东西 | 位置 | 说明 |
|---|---|---|
| 图标源 | `subproject/tauri_app/output/make-icon.py` | 用 PIL 画闭环控制框图（渐变圆角底 + 白色线条），输出多尺寸 ico |
| 图标产物 | `subproject/tauri_app/src-tauri/icons/icon.ico` / `icon.png` | 打包（tauri `bundle.icon`）和运行时窗口图标都用它 |
| 桌面快捷方式 | `AgentHub.lnk` | 指向 `src-tauri\target\release\agenthub.exe`，图标同上 |
| 重新生成 | `output/make-shortcut.ps1` | `run.bat` 启动时若快捷方式不存在会自动调一次 |

快捷方式直接跑 release 产物（不经 cargo），所以启动不闪黑框。
配合单实例（`tauri-plugin-single-instance`）：应用已开着时再点图标，
回调会把窗口 `unminimize + show + set_focus`，不会开第二个实例。

> PowerShell 5.1 读 `.ps1` 默认按 ANSI 解码，脚本文件必须存成 **UTF-8 带 BOM**，
> 否则中文注释会让引号配对失败、报「字符串缺少终止符」。

---


### 4.8 终端粘贴卡顿 / 会话历史恢复（两个老问题）

**粘贴根本不生效（按压 Ctrl+V 终端里出现 `^V`）。** 真正的原因在 xterm.js：
它把 Ctrl+V 当成控制字符 `\x16` 直接写给 CLI，并 `preventDefault()` 掉了浏览器的原生粘贴，
所以 CLIP 内容永远进不了终端（xterm 自己只认 Shift+Insert）。

修法：用 `term.attachCustomKeyEventHandler` 接管

| 按键 | 行为 |
|---|---|
| `Ctrl+V` / `Ctrl+Shift+V` | 读剪贴板（主进程 arboard IPC）→ `term.paste(text)`，正确处理 bracketed paste |
| `Ctrl+Shift+C` | 复制选区 |
| `Ctrl+C` | 只在**有选区**时复制，否则照旧发给 CLI 当中断键 |
| 右键 | 有选区复制，没选区粘贴（和 Windows Terminal 一致） |

剪贴板走主进程 IPC 而不是 `navigator.clipboard`，避免自定义协议（`tauri://`）下的权限/上下文问题。

**粘贴卡顿。** 另一个原因是「自动重聚焦」太勤：
每来一批终端输出就在 400ms 后检查光标，如果光标被 TUI 甩到屏幕最右就
`textarea.blur() + focus()`。而 TUI 每次收到焦点变化都会**整屏重绘**，
于是「输出 → 重绘 → 再检查 → 再重绘」形成抖动；粘贴时正好撞上 blur 窗口，
粘贴事件就丢了（看起来像没粘上）。

修法：
- 检查间隔 400ms → **1200ms**（等输出真正安静下来）
- **粘贴期间（1.5s）不动焦点**，组字期间也不动
- 每个会话重聚焦**冷却 8 秒**，不可能再形成循环
- 大段粘贴给一个 toast（「已粘贴 N 字符 / N 行」），让用户确认真的粘上了
  （Claude Code 本身会把多行粘贴折叠成 `[Pasted text #1 +N lines]`，这是它的设计）

**重启后看不到历史会话。** 根因：`SessionManager` 只把会话放在内存 `map` 里，
应用退出就没了。修法：
- 会话元数据 + 最近 16KB 输出写到 `%APPDATA%\AgentHub\sessions.json`（变更后 800ms 去抖保存）
- 启动时 `loadSaved()` 把它们恢复成 **exited** 状态（不自动起进程）
- 打开会话的「终端」页时，把存档输出补写到 xterm（`preload()`）
- 打开「对话」页时照旧读 CLI 的 transcript（`~/.claude/projects/**/<cliSessionId>.jsonl`），
  所以历史对话能完整显示
- 点「重启」会用 `--resume <cliSessionId>` 接着聊（见 4.9：现在直接点会话就会接着跑）


**顺带修的性能问题**：`session.output = (output + data).slice(-64KB)` 每来一个
chunk 就切一次大字符串（Claude Code 流式输出时 chunk 很密），改成超过 2 倍上限才裁剪。

### 4.9 点开旧会话 = 原地接着跑（不是另开一个）

需求原文：「退出后再打开会话要保留之前的历史会话信息，**再次点开会话后直接启动，
而不是又重新开一个窗口**」。

原来有两个毛病：

| 毛病 | 原因 |
|---|---|
| 点开会话只是「看看」 | 侧栏点击走的是 `selectSession()`，只切视图，不起进程 |
| 点「重启」会**多出一个会话** | 走的是 `api.sessions.start()` —— 新建一个 id 新的会话条目，旧条目还在列表里，看起来像「重开了一个」 |

改成**原地恢复**（`SessionManager.resume(id)`）：

- **会话 ID 不变** → 备注、对话记录、侧栏位置、推送开关全部还在
- **历史输出留着** → 终端里能看到上次干到哪了（`output` 不清空）
- **进程用 `--resume <cliSessionId>` 接回上次的对话** → Claude Code 接着上文的上下文继续
- 供应商按 `supplierId` 找回原来那家（存档里只存了 id，恢复出来的会话没有 supplier 对象）

实现上复用 `_respawn()`（原先给「换供应商」用的原地重启）：它只换 pty、不换会话对象，
再靠**代次号**（`gen`）让旧 pty 的回调失效。

细节：

- 恢复出来的会话 `cliSessionId` 可能对应一个**没有对话内容**的 transcript
  （比如上次刚起来就被关掉了）——`--resume` 会报「No conversation found」，
  所以 `_respawn()` 先问 `history.hasConversation()`；没有上文且 transcript 已存在时
  换一个新 uuid 从零开始（否则 Claude Code 报「Session ID ... is already in use」）。
- 侧栏点击的行为现在是：**运行中 → 只切过去；已退出 → 原地拉起来**。
  正在跑的会话再点一次不会起第二个进程（`status === 'running'` 直接返回）。
- 头部按钮文案也跟着变：已退出的会话显示「继续」而不是「重启」。

验证（CDP 驱动，`output/test-inplace-resume.mjs`）：重开 App 后会话/备注/对话历史/终端输出
都在；点一次会话后 —— 会话数不变、会话 ID 不变、`cliSessionId` 不变、状态变 running、
有 pid、终端里能看到上次的对话。

## 5. 开屏动画与图标

**开屏**（参考 Antigravity 的启动节奏，全程约 1.9 秒，点一下可跳过）：
闭环标记逐笔描线（0.08s 起，四条边错峰 0.32 / 0.5 / 0.68 / 0.9s）→
`AgentHub` 字标淡入（1.02s）→ 英文字幕 + 扫描线（1.2s）→ 整体模糊淡出（0.46s）→
工作区错峰入场（活动栏 1.3s → 侧边栏 → 卡片 → 标题 1.38s → 页签 1.44s → 内容 1.5s → 状态栏 1.58s）。
**开屏只显示英文**（`AgentHub` / `MULTI-SESSION CLI ORCHESTRATOR`），不出现中文。

**图标全部换成控制系统的符号**（`renderer/app/icons.js`）：

| 位置 | 图标 | 含义 |
|---|---|---|
| 会话 | 方框 + 反馈回路 | 闭环控制框图 |
| 工程目录 | 机器人 | 群体机器人 |
| 时间线 | 阻尼振荡曲线 | 阶跃响应 |
| 模型供应商 | 双数据源汇流 | 多源切换 |
| API 用量 | 仪表盘 | 计量 |
| 关于 | ∫ | 积分环节 |
| 新建会话 | 靶心 + 加号 | 设定值 |
| 独立窗口 | 两个视窗 | 分屏 |
| 结束 | 方波 | 控制信号 |
| 品牌标记 | 闭环框图 | 同「会话」 |

---

## 6. 数据流

```
Rust 后端                                渲染进程
────────                                ────────
SessionManager                          TerminalManager
  └ portable-pty (ConPTY) ─data─►  Tauri 事件   └ xterm.Terminal
        ▲                              │
        └──────write(data)─────invoke──│  onData
                                       ▼
                                     后端写回 pty
```

* 会话元数据（名称、目录、模型、供应商、状态、备注）存在 `%APPDATA%\AgentHub\agenthub.json`。
* **对话历史**直接读 CLI 自己的 transcript，不额外采集：
  * Claude Code → `~/.claude/projects/<cwd变形>/<uuid>.jsonl`
  * Codex → `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`
  * cwd 变形规则：非字母数字全换成 `-`。

---

## 7. 目录

```
subproject/tauri_app/
├─ renderer/          前端（原生 ES Module，无构建链）
│  ├─ index.html      外壳 + 开屏层
│  ├─ tauri-api.js    window.api 桥（Tauri invoke / event）
│  ├─ styles/theme.css  主题与全部动画
│  ├─ vendor/         xterm.js + addon（自带，不依赖 npm）
│  └─ app/
│     ├─ main.js      状态与视图调度
│     ├─ terminal.js  xterm.js 封装（含输入法状态监听）
│     ├─ timeline.js  活动时间线（甘特图）
│     ├─ panels.js    欢迎页 / 概览 / 对话
│     ├─ dialog.js    新建会话 / 设置 / 数据导入
│     ├─ icons.js     控制主题的内联 SVG 图标
│     └─ util.js      小工具
├─ src-tauri/         Rust 后端
│  ├─ src/
│  │  ├─ main.rs     Tauri 入口 + 全部 IPC command + 手机服务生命周期
│  │  ├─ store.rs    设置 / 备注 / 目录 / 模型配置 / 模板持久化
│  │  ├─ sessions.rs 会话管理（portable-pty 生命周期）
│  │  ├─ commands.rs 命令行工具探测与命令拼装
│  │  ├─ history.rs  读取 Claude Code / Codex 的对话记录
│  │  ├─ suppliers.rs  读 llm_supplier.xlsx
│  │  ├─ migrate.rs  cmd manager 数据扫描与导入
│  │  ├─ usage.rs    API Token 用量统计
│  │  ├─ quota.rs    套餐余量查询
│  │  ├─ notify.rs   Bark / ntfy / webhook 推送
│  │  ├─ remote.rs   手机联动 HTTP 服务（axum + SSE）
│  │  └─ util.rs     小工具
│  ├─ icons/          应用图标
│  └─ tauri.conf.json 窗口与打包配置
├─ input/             配置与素材
└─ output/            构建与测试脚本
```

> 原 Electron 版（`main.js` + `src/*.js`）在 `electron` 分支里，结构一一对应。

---

## 8. 已知边界

* 终端里的中文由 xterm.js 渲染，**依赖系统装了中文字体**；缺字体时会出现方框（不影响输入）。
* `.cmd` 垫片通过 `cmd.exe /d /c <包装脚本>` 启动，多一层 cmd 进程；对 TUI 程序无影响。
* 无边框窗口（`decorations: false`）的标题栏是自绘的，最小化/最大化/关闭按钮由前端提供。
* 单实例锁：重复启动只会把已有窗口叫到前台，不会开第二个实例。

---

## 9. 踩过的坑（都是真出过问题的）

### 9.1 手机推送发不出去 —— 一口气查了四个叠加的 bug

症状：开了推送，手机收不到任何通知。

| # | 问题 | 表现 |
|---|---|---|
| 1 | `hook.cmd` 缺 `Content-Type: application/json` | axum 的 `Json` 提取器按 Content-Type 决定怎么处理，缺了直接 415 拒收，事件根本没进服务端 |
| 2 | 推送是 `await` 的 | Bark 是公网请求，慢一点就拖过 `curl -m 5` 的超时，Claude Code 认为 hook 失败 |
| 3 | 会话 id 对不上 | 推送开关按 AgentHub 会话 id（`s_xxx`）存，hook 带来的是 CLI 的 session_id（UUID）→ 永远查不到 |
| 4 | JSON 响应没 charset | axum 的 `Json` 只写 `application/json`，部分客户端按本地编码解 → 中文乱码 |

第 5 个更隐蔽：**reqwest 会自动读环境变量里的 `HTTPS_PROXY`**，
而 Clash Verge 把 `HTTPS_PROXY` 指向 `127.0.0.1:7897` ——
那些站点在 Clash 里是**直连规则**，走代理反而连不上（`tls handshake eof`），
而 `curl --noproxy "*`` / PowerShell 都正常。修法是启动时把代理变量摘掉
（`notify::disable_env_proxy`），要用代理再显式设 `AGENTHUB_PROXY`。

### 9.2 改了前端但界面没变

Tauri 把前端资源编进二进制，**cargo 不知道 `renderer/` 变了**，
`tauri-codegen` 不会重新打包 → exe 里还是旧 JS。
修法：`build.rs` 里加 `println!("cargo:rerun-if-changed=../renderer")`。

### 9.3 新会话莫名带着上一条的备注

`store.seed_note_from_cwd()` 会让新会话继承**目录默认备注**，
于是同一个目录下新开的会话全带着「排队等编译」这种旧备注，分不清谁是谁。
现在**不再自动继承**：备注只在该会话自己被写过时才显示。

### 9.4 侧栏重绘把滚动位置冲掉

一开始每次事件都 `innerHTML = ''` 全量重建侧栏 —— 滚动位置归零、hover 丢失、
CSS transition 根本没机会播放（元素是新的，动画从头开始）。
改成 `syncList()` 按 key 复用节点，只有真正增删的行才走动画。

### 9.5 复用节点时数据过时

复用节点后，`update` 回调闭包里捕获的还是**渲染时的旧对象** ——
会话改名后侧栏不更新。修法：`syncList` 把本次渲染的最新数据一起传给 `update`。

### 9.6 端口被占时整个应用崩掉

手机联动服务的端口被占（另一个实例还在跑）时，`bind` 失败一路传到 `expect()` → panic → exit 101。
GUI 程序没有 stderr，用户只看到「窗口闪一下就没了」。
现在：端口冲突降级为「服务未启动」，主功能照常用；panic hook 把原因写进日志并弹提示。

### 9.7 锁中毒会连锁崩

Rust 的 `Mutex` 在持锁线程 panic 后被标记 poisoned，之后每次 `lock()` 都返回 `Err`，
而 `lock().unwrap()` 会**再次 panic** —— 一个局部 bug 能让整个应用崩掉。
全部 66 处换成抗毒化的 `lock_safe()`。

### 9.8 Windows 脚本的编码会被 git 改写

`cmd.exe` 按本地代码页读 `.bat`，PowerShell 5.1 按 ANSI 读 `.ps1` ——
两者都要 UTF-8（后者还要带 BOM）。而 `git` 的 text 过滤器会转码、剥 BOM。
修法：`.gitattributes` 里把 `*.bat` / `*.cmd` / `*.ps1` 标成 `binary`，
不参与任何转换。


## 10. 0.5.0 新增（2026-12-30）

- **自绘弹窗**：`dialog.js` 的 `confirmDlg` / `promptDlg` 复用 `openDialog`，替换掉所有原生
  `confirm()` / `prompt()`；破坏性操作主按钮带 `.danger`（红色）。
- **工作区**：会话分组键 `dirKeyOf`（小写 + `/`），元数据存 `agenthub.json` 的 `workspaces`
  `{ "<dirKey>": { alias, pinned } }`；组标题可点击折叠（localStorage `agenthub.collapsedGroups`），
  右键重命名 / 置顶。
- **概览**：`history::read_conversation` 额外返回 `usage`（最后一条 assistant 消息的
  input + cache_read + cache_creation）与 `files`（Edit / Write / MultiEdit / NotebookEdit 去重）；
  前端按供应商 `contextLimit`（缺省 200000）算百分比，改动文件点击走 `shell_show_item`。
- **子代理**：`history::list_subagents` / `read_subagent_chat` 读
  `~/.claude/projects/<proj>/<sessionId>/subagents/agent-*.meta.json` + `.jsonl`；
  会话头胶囊 → `pickSubagent` 谱系列表 → `showSubagentChat` 只读对话。
- **MCP**：`mcp_list` 只读解析 `~/.claude.json`（顶层 + projects[*].mcpServers）与
  `~/.codex/config.toml` 的 `[mcp_servers.*]`，设置里只展示不改配置。
- **定时任务**：`scheduler.rs` 后台线程每 30 秒扫 `schedules`：
  `daily{time:"HH:MM"}` / `interval{minutes>=5}` / `once{at}`；到点会话不在跑先 `resume`
  再写 `prompt + \r`；每次执行记 `lastRunAt` + `history`（最多 20 条）；一次性任务跑完自动停用；
  迁移来的、没有 `rule` 的记录跳过不动。创建弹窗带「授权确认」卡（下次触发时间 + 提示词）。
- **审批**：`PermissionRequest` hook → `SessionManager::set_approval_by_cli` 挂
  `pendingApproval {tool, summary, at}`（`public_view` 带出）；`Stop` hook、`write()`、`stop()`、
  `launch()` 清除。桌面端终端顶部 `.approval-bar` 浮条，「允许」发 `\r`、「拒绝」发 `\x1b`；
  手机卡片同样有按钮，按键行「允许 / 拒绝」也是这两个字节。
- **分叉**：`sessions_fork` 以 `resumeId=原 cliSessionId` + `forkSession:true` 启动新会话
  （`build_command` 给 Claude 追加 `--fork-session`）；Claude 自己生成新 session id，
  `watch_fork_session_id` 后台在项目目录里认领新出现的 `UUID.jsonl`。
- **手机服务**：`/api/sessions/:id/input` 支持 `requestId` 幂等（`RemoteCtx.recent_inputs`，
  最近 200 条）；推送 URL 追加 `&session=<AgentHub id>`，`panel.html` 读 `?session=` 定位并展开；
  `console_url_for` 在 host 为 `0.0.0.0` / 空时换成本机局域网 IP（UDP connect 探测）；
  设置里 `mobile_firewall_status` / `mobile_firewall_allow`（PowerShell + UAC）与
  `mobile_console_url`（给二维码用）。
- **对话 Markdown**：`markdown.js` 先整段转义再按白名单替换（代码块 / 行内代码 / 粗斜体 / 标题 /
  列表 / 引用 / http(s) 链接），不透传原始 HTML。

## 11. 0.6.0 UI 质感升级（2026-12-30）

- **白色滚动条的根因**：① `:root` 没有 `color-scheme: dark` → WebView2 把标准滚动条 / 下拉 / 复选框 / 日期选择器按亮色画；
  ② `.sidebar-list { scrollbar-width: thin }` 在 Chromium 121+ 里让该元素的 `::-webkit-scrollbar-*` 失效，改走标准滚动条。
  修法：`:root { color-scheme: dark }`；删掉 `scrollbar-width`；滚动条统一 `--scroll-thumb*` 蓝灰半透明 token（侧栏 8px、其它 10px、终端同步）。
- **令牌（`:root`）**：表面 `--bg-0..4` 重定为偏蓝灰、拉开层级；`--hairline` / `--inner-hi`（内高光）；强调色角色表
  `--accent / --accent-hi / --accent-pressed / --accent-bg / --accent-bg-strong / --accent-line / --accent-glow / --on-accent`；
  `--fs-*` / `--sp-*` / `--elev-*` / `--card-shadow` / `--dur-*`；`body { font-variant-numeric: tabular-nums }`。
- **强调色预设**：`:root[data-accent="violet"|"teal"]` 只覆盖强调色角色与 `--brand-2`；`main.js applyAccent()` 读
  `settings.accent`（默认 blue 不写 data-accent）；设置弹窗「强调色」分段控件点选即写 `data-accent` 预览，保存后落盘。
- **组件（theme.css 末尾「UI 质感升级（0.6.0）」段）**：标题栏 48px 玻璃 + `.tb-chip` 运行状态胶囊（`renderStatus` 更新）；
  页签 `.seg-tabs` 分段控件；侧栏 sticky `.group-label`、`.ios-group .item` 悬停渐变 + 选中左指示条、运行点呼吸光晕、
  `.pin-bar` 卡片化；主区径向光晕 + 卡片阴影；欢迎页 `.welcome-glow` + `.welcome-tips` + 卡片化目录；
  `.mask` 模糊 + `.dialog` 圆角 16 顶部渐变 + 输入框统一焦点态；状态栏 chip 化。
- **`syncList` 排序修复**：容器里的非复用节点（置顶区 `.pin-bar`、退场中的行）不参与 cursor 推进，数据项不会再插到置顶区前面。
- **空状态**：`.empty-hint` 统一样式（居中 / 次级色 / 26px 留白 / 可放按钮）；侧栏 `sidebarEmpty()` 走 `syncList` 的 `empty` key。
- **弹窗布局**：`.dialog` display:flex 列 + `overflow:hidden`；`h2/.sub/.foot` 不收缩；`.form` 自己滚。

## 12. 0.7.0 活动时间线 + 会话栏工作状态（2026-12-30）

- **甘特图（`timeline.js`）**：摘要条 `.tl-stats`（会话数 / 运行中 / 待确认 / 累计活跃 / 最长）；
  行结构 `[.tl-dot 状态点][.tl-name 名称+模型·供应商][.tl-track 分段条][.tl-dur 时长]`；
  轴与网格对齐：`.tl-axis { margin-left:220px; margin-right:82px }`，`.tl-grid` 同偏移画竖网格线和
  `.tl-now-line`「现在」线；分段条 `.tl-bar` 内嵌 `.tl-bar-txt` 模型名（窄条 overflow 裁掉），
  运行中最后一段加 `.live`（条尾 `.cap` 呼吸）；`opts.onSelect` 点行打开会话。
- **会话栏状态**：`isHot(s)` = 运行中且 6 秒内有输出（`data` 事件里本地更新 `lastActivityAt`）；
  `itemClass` 输出 `active / unread / done / needs / hot`；`dotClass` 输出 `running / pending / exited`；
  `.work-ind` 三根跳动竖条；`.state-chip.done|needs` 角标；`.gl-live` 分组「有人在跑」小绿点；
  `startWorkTicker()` 每 1.5 秒只改行 class（不重建 DOM）。
- **完成提醒**：`remote.rs handle_hook` 额外 `app.emit("hook:event", {kind, sessionId(AgentHub id),
  cliSessionId, title, text, at})`；`tauri-api.js` 暴露 `api.hooks.onEvent` / `api.app.attention`；
  `main.js onHookEvent`：Stop 且不在看 → `state.done.add(id)` + `alertSession('done')`；
  PermissionRequest → `alertSession('needs')`。`alertSession` = toast + `playAlertSound`（WebAudio
  合成，无音频文件）+ `requestUserAttention`（未聚焦时）+ `updateTitleBadge()`（`(N) AgentHub`）。
  清掉时机：`selectSession`、`data` 新输出、窗口 `focus`（只清当前选中）、`removed`。
- **审批清理**：`SessionManager::write` 只在非焦点上报序列（`\x1b[I` / `\x1b[O`）时清
  `pending_approval`，避免 xterm 聚焦握手误清。
- **设置**：`desktopAlerts`（默认 true，store.rs DEFAULT_SETTINGS + 设置弹窗复选框）。

- 0.7.1：去掉 `.work-ind` 小竖条；运行中改为 `.item .dot.running::after` 旋转弧（conic-gradient + radial mask）+ `.ios-group .item.running:not(.hot)::before` 行底色呼吸 + `.ios-group .item.hot::before` 整行扫光。

- 0.7.2（去圆点）：行首 `.rail`（`.exited` 暗短轨 / `.running` 强调色 `rail-flow` 流光、`.hot` 加速 / `.pending` 琥珀流光）；未读不再用 `::after` 蓝点，改为 `.state-chip.unread` 文字标签（与 done/needs 同款）；去掉 `.gl-live` 绿点，`.gl-count.has-unread` 计数 pill 变蓝；标题栏/状态栏运行胶囊去点只留文字（`.tb-chip.on` / `.sb.on` 文字变绿）；去掉 `running:not(.hot)::before` 行底色呼吸。

- 0.7.4：整体移除「未读」显示（`state.unread`、`.item.unread` 样式、未读文字标签、折叠组 `has-unread` 一并删除）——后台状态只保留 细轨流光 / `✓ 完成` / `待确认`。

- 0.7.5：皮肤模板预览 —— `theme.css` 追加 `:root[data-skin="a|b|c|d"]` 四套（A Liquid Glass 玻璃 chrome+胶囊按钮+大圆角 / B Fluent 2 中性灰+青蓝+小圆角扁平 / C AI-Native 深靛+紫青渐变 / D Aurora Glass 极光 mesh+半透明玻璃卡片）；`main.js applySkin()` 读写 `settings.skin`；设置弹窗「界面风格（预览）」seg 点击即生效、取消还原（取消时同样还原强调色预览）。
