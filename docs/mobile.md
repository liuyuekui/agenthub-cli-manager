# 手机联动方案（iPhone ↔ AgentHub）

> 目标：任务跑完 / 卡住等确认时，手机上收到通知；**在手机上就能下下一步指令**。

## 一、先说结论：哪些方案能直接用，哪些不能

| 方案 | 能否「通知 + 手机下命令」 | 在你这台机器上 |
|---|---|---|
| **Claude Code 官方 Remote Control**（`/config` 里的 `Push when Claude decides` / `Push when actions required`） | ✅ 唯一官方能直接在手机上**批准/回复**的 | ❌ 必须是 Pro/Max 订阅 + claude.ai OAuth，**API Key 模式（含自定义 MiniMax/DeepSeek 端点）直接不可用** |
| **dsh-Go**（AGPL-3.0，~38k star） | ✅ 双模式：本机跑 / 遥控电脑（SSH 或 **WebRTC DataChannel 直连**） | ❌ 只有 Android 版，iPhone 用不了；但**架构值得抄**（本机 + 遥控双模式、消息可插队） |
| **VibeTunnel**（MIT，~4.7k star） | ✅ 终端直接进浏览器，手机上看输出、发按键 | ❌ **不支持 Windows**（你的机器是 Windows） |
| **Happy**（MIT，~15k star） | ✅ 端到端加密、扫码配对、推送 | ⚠️ 要用 `happy claude` 替换掉 `claude`，等于换掉整个工作流 |
| **Collie**（MIT，自托管 PWA） | ✅ 无账号、无应用商店 | ⚠️ 依赖 tmux/zellij 接管会话，和 AgentHub 的会话管理会打架 |
| **claude-code-remote**（Tailscale + ttyd + tmux） | ✅ 带语音输入的移动 UI | ⚠️ 同样依赖 tmux |
| **Bark**（MIT，iOS-only） | 通知 ✅ / 命令 ❌ | ✅ iPhone 原生、**可穿透静音与勿扰**（critical alert）、自建约 20MB |
| **ntfy**（开源，跨平台） | 通知 ✅ **命令也 ✅（同一个 topic 收发）** | ⚠️ 官方服务器 2026-10 起有已知的 iOS 投递失败窗口（每小时第 23 分钟那档，约 43% 失败）；自托管仍需 ntfy.sh 转发才能秒达 |
| **Gotify** | 通知 ✅ | ❌ 官方 App 只有 Android |

**结论**：官方方案被 API Key 模式卡死，dsh-Go / VibeTunnel 分别被 iPhone / Windows 卡死。
所以走 **Bark 通知 + AgentHub 自带手机控制台 + Tailscale 直连** 这条路，
把 dsh-Go 的「本机 + 遥控」双模式思想搬过来，但**不引入 tmux/ttyd 这类外部依赖** —— 我们自己的会话管理器已经掌握着每一个 pty。

## 二、推荐架构

```
┌───────────── iPhone ─────────────┐
│  ntfy App（通知）                 │
│  Safari 打开 AgentHub 手机控制台   │
└──────────┬───────────┬───────────┘
           │ 推送        │ HTTPS / Tailscale IP
           ▼           ▼
   ntfy.sh / Bark    AgentHub 内置 HTTP 服务（127.0.0.1:8777）
                            │
                            ├─ 事件源：Claude Code 的 hooks
                            │     Notification / PermissionRequest / Stop
                            │        └─ POST /api/hook  →  推送 + 记录
                            │
                            ├─ 命令入口：ntfy topic 轮询 / 控制台输入
                            │     状态 · 继续 · 选 N · 停止 · 新建 <目录>
                            │        └─ 直接写进 pty（等同于你按了键盘）
                            │
                            └─ 实时输出：SSE 推给手机
```

### 1. 通知（Bark 优先，ntfy 备用）

* **Bark**：`POST https://api.day.app/<key>`，JSON `{title, body, group, level, sound, url}`。
  iPhone 原生通知、可穿透勿扰；服务器可自建（~20MB，MIT）。
* **ntfy**：`POST https://ntfy.sh/<topic>`，header 带 `Title / Priority / Tags / Click`。
  唯一能**双向**的通道：电脑订阅 topic，手机发消息到同一个 topic 就能下命令。

### 2. 事件源用 hooks，别去猜终端

Claude Code 的 hooks 会把事件 JSON 从 stdin 传给命令，事件类型正好覆盖我们要的：

| 事件 | 触发时机 | 用途 |
|---|---|---|
| `Notification` | 权限确认后约 6s、空闲等待约 60s | 「卡住了/在等你」 |
| `PermissionRequest` | 立刻 | 「要你批准」 |
| `Stop` | 每轮结束（带 `last_assistant_message`） | 「做完了」+ 最终回复正文 |

AgentHub 启动 Claude Code 时，已经在写 `--settings` 文件了，**顺手把 hooks 也塞进去**，
hook 命令就是一行 `curl -X POST http://127.0.0.1:8777/api/hook -d @-`，
事件里带 `session_id`，正好对上我们的 `cliSessionId`。

### 3. 命令怎么落到终端

AgentHub 已经有 `sessions.write(id, data)`（写进 pty），
所以手机发来的文本**原样写进 pty**，等同于你在电脑前敲键盘：

| 手机上发 | 效果 |
|---|---|
| `状态` | 回一条会话清单（哪些在跑、用的哪家供应商/模型） |
| `继续` / 任意一句话 | 作为输入发给当前会话的 CLI |
| `选 2` 或 `2` | 回答 Claude Code 的选项提问（写 `2` + 回车） |
| `y` / `n` / `Esc` | 批准 / 拒绝 / 中断 |
| `停止` | 结束当前会话 |
| `新建 <目录>` | 按该目录起一个新会话 |

### 4. 联网方式

* **Tailscale**（推荐）：手机和电脑装同一个 tailnet，访问 `http://<tailscale-ip>:8777`，无需公网域名、不暴露端口。
* **Cloudflare Tunnel**：给个临时公网域名，适合人在外面。
* **仅局域网**：只监听内网 IP。

## 三、为什么不直接用现成项目

* 现成方案都要**接管会话**（tmux/ttyd）或**换掉 CLI**（`happy claude`），
  和 AgentHub 自己的会话管理重复，还会引入两套状态。
* AgentHub 已经掌握每个 pty：能实时看输出、能写输入、能知道用的哪家供应商/模型。
  手机控制台只是把这些能力用响应式网页暴露出去 —— **几百行的事**。

## 四、实现清单

| 模块 | 文件 | 做什么 |
|---|---|---|
| 推送 | `src/notify.js` | Bark / ntfy / 自定义 webhook 三种通道 |
| 远控服务 | `src/remote.js` | HTTP 服务 + 手机控制台页面 + SSE + 命令入口 |
| hooks 注入 | `src/commands.js` | 往 `--settings` 文件里加 hooks |
| 配置 | `src/store.js` | 手机联动设置（通道、地址、端口、开关） |
| 界面 | `renderer/app/dialog.js` | 设置里的「手机联动」区块 |

## 五、已经实现的部分（本仓库）

| 文件 | 作用 |
|---|---|
| `src/notify.js` | 推送通道：**Bark**（iPhone 原生、可穿透勿扰）/ **ntfy**（通知 + 收命令）/ 自定义 Webhook |
| `src/remote.js` | 内置 HTTP 服务：手机控制台页面、SSE 实时输出、命令入口、hook 接收、ntfy 轮询 |
| `src/commands.js` | 往 Claude Code 的 `--settings` 里注入 **hooks**（Notification / PermissionRequest / Stop） |
| `src/store.js` | `settings.mobile` 配置（通道 / 地址 / topic / 设备码 / 端口 / 监听地址） |
| `renderer/app/dialog.js` | 设置里的「手机联动」区块 |

### 手机上能做什么

控制台（手机 Safari 打开 `http://<电脑地址>:8777/`）：会话列表、实时输出、快捷按钮（1/2/3、同意、拒绝、中断、停止）、底部命令框。

命令（控制台输入框，或 ntfy App 发到同一个 topic）：

| 命令 | 效果 |
|---|---|
| `状态` | 汇报所有会话（名字 / 状态 / 供应商 / 模型 / 目录 + 最近输出） |
| `继续` | 往当前会话发「继续」 |
| `选 2` / `2` | 回答 Claude Code 的选项提问 |
| `同意` / `拒绝` / `中断` | y / n / Ctrl+C |
| `停止` | 结束当前会话 |
| `新建 <目录>` | 按该目录起一个新会话 |
| 其它任意文字 | 原样作为输入发给当前会话（等同于你在电脑前敲键盘） |

### 事件从哪来

用 Claude Code 的 **hooks**（不是去终端里猜）：AgentHub 启动 Claude Code 时会写一份 `--settings`，
里面带三个 hook，事件 JSON 从 stdin 传给命令：

```
Notification      权限确认后约 6s、空闲等待约 60s
PermissionRequest 立刻（要你批准）
Stop              每轮结束，带 last_assistant_message（最终回复正文）
```

hook 命令把事件 POST 到 `http://127.0.0.1:8777/api/hook`，服务端再推给手机。

### 两个 Windows 上的坑（都踩过）

1. **hook 是用 PowerShell 跑的**。Electron 进程继承的环境里没有 `SHELL`，Claude Code 就退回 PowerShell；
   而 PowerShell 里 `curl` 是 `Invoke-WebRequest` 的别名，`curl -s -m 5 ...` 直接解析报错
   （`ParserError: UnexpectedToken`）。
2. **PowerShell 里光写 `"C:\path\x.cmd"` 只是字符串，不会执行**（要 `&` 或 `cmd /c`）。

所以最终做法是：把命令落成一个 `.cmd` 脚本文件，hook 命令写成 `cmd /c "<脚本路径>"` ——
cmd / PowerShell / sh 三种 shell 都能跑，而且不依赖 PATH 里有没有 curl（脚本里写绝对路径）。


### 推送策略：任务级 / 对话级，默认关

**默认什么都不推。** 要推的会话，用左边的**铃铛**（会话标题栏也有一个）单独打开；
打开铃铛时如果总开关是关的，会顺手把总开关一起打开并提示你。

| 粒度 | 什么时候推 | 适合 |
|---|---|---|
| **任务级**（默认） | 整个任务跑完（CLI 进程退出）才推一次「任务完成」 | 一口气跑很久的活，中途不打扰你 |
| **对话级** | 每轮对话结束就推一次「对话完成」（带这一轮的回复正文） | 你想盯着每一轮 |

两种粒度都会推「需要你确认」（权限请求）—— 那是阻塞着等你的事。

设置里还有「所有会话都推」开关（默认关），一次给所有会话开，不用逐个点铃铛。

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | **false** | 总开关 |
| `granularity` | `task` | `task` 任务级 / `turn` 对话级 |
| `sessionPush` | `{}` | `{会话id: true}`，每个会话单独决定 |
| `allSessions` | false | 一次全开 |

### Bark 怎么用（iPhone 通知）

Bark 是一个开源的 iOS 推送 App（[Finb/Bark](https://github.com/Finb/Bark)，MIT），
不需要注册账号，App Store 里直接装。

**第 1 步：装 App、拿设备码**
App Store 搜 "Bark" 安装，打开后首页会显示一个类似 `https://api.day.app/XXXXXXXX` 的地址，
**最后那一段就是设备码（device key）**，长按可复制。

**第 2 步：填进 AgentHub**
设置 → 手机联动 →

| 字段 | 填什么 |
|---|---|
| 启用手机联动 | 勾上 |
| 推送通道 | 选 **Bark（iPhone 原生通知）** |
| ntfy topic / Bark 服务器地址 | 用公共服务器就留空（默认 `https://api.day.app`）；自建就填你的服务器地址 |
| **Bark 设备码 / ntfy 访问 token** | 粘贴上面那串设备码（只要最后一段，不要带前面的域名） |
| 本机服务端口 / 监听地址 | 默认 `8777` / `127.0.0.1`；想让同一 Wi-Fi 下的手机访问就填 `0.0.0.0` |
| 手机访问地址 | 写手机上能打开的地址，比如 `http://192.168.1.23:8777/`（点通知直接进控制台） |

**第 3 步：点「测试推送」**
手机上应该立刻收到一条「AgentHub 测试推送」。没收到就看下面两条。

**常见问题**

| 现象 | 原因 |
|---|---|
| 提示 `key is invalid` | 设备码复制错了（不要带 `https://api.day.app/` 前缀，只要最后那段） |
| 提示 `failed to get device token` | 同上，或设备已被删除，重新从 App 里复制 |
| 没收到但也没报错 | 检查 iPhone 的「专注模式 / 静音」——`level` 设成 `timeSensitive` 可以穿透静音 |
| 想自建 Bark | `docker run -d -p 8080:8080 -v /your/path:/data finb/bark-server`，服务器地址填你自建的，设备码用自建服务器生成的那个 |

AgentHub 侧的推送请求就是 Bark 的标准接口：

```
POST https://api.day.app/<设备码>
Content-Type: application/json

{"title":"任务完成","body":"……最终回复正文……","group":"AgentHub",
 "level":"active","url":"http://192.168.1.23:8777/","isArchive":1}
```

`url` 是点通知后打开的地址 —— 填了「手机访问地址」就会直接跳到控制台。

## 六、已知边界

* 电脑休眠 / 关机 → 收不到推送，也没法下命令（和所有同类方案一样）。
* ntfy 官方服务器有已知的 iOS 投递失败窗口；要稳就自建 Bark，或用 ntfy 自托管 + Android 侧。
* Claude Code 的 hook 失败是**静默**的（不会打断会话），所以推送漏了不会影响干活。
* 权限确认在 CLI 里是**阻塞式**的：手机上批了，电脑上那个终端也会继续跑 ✓。
